/**
 * Focused verification for the operator inference test interface: widget
 * registration and rendering, the view contract's validation, the service over
 * a real protocol connection, incremental accumulation, coherent settlement,
 * cancellation reporting, bounded history and explicit refusals.
 *
 * The executable fixtures below are synthetic test fixtures that speak the
 * protocol's framing and message contract; they are not capability
 * implementations and are labelled as such. Live provider verification is
 * gathered separately.
 */

import assert from "node:assert/strict"
import net from "node:net"
import { test } from "node:test"

import { JSDOM } from "jsdom"

import {
  type NativeInferenceHistoryEntry,
  type NativeInferencePhase,
  type NativeInferenceRequestView,
  type NativeInferenceView,
  isNativeInferenceRequestView,
  isNativeInferenceView
} from "../../common/native-engine-inference"
import { NativeInferenceService } from "../../extension/native-engine/inference-service"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"
import {
  type Message,
  FrameDecoder,
  FrameEncoder,
  NativeProtocolClient,
  decodeMessage,
  encodeMessage
} from "../../native-protocol"
import { widgetRendererFor } from "../../webview/widget-renderers"
import {
  NativeEngineInferenceWidget,
  inferenceStatistics,
  nativeInferencePhaseLabel,
  prefillPercentage
} from "../../webview/widgets/native-engine-inference"

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const settleUntil = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> =>
{
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline)
  {
    if (predicate()) return true
    await settle(50)
  }
  return predicate()
}

/**
 * Synthetic fixture endpoint: speaks the protocol framing and answers each
 * invocation with the supplied script. It is a verification fixture, not a
 * capability implementation.
 */
const startFixture = (respond: (message: Message) => Message[]) =>
  new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) =>
  {
    const encoder = new FrameEncoder()

    const server = net.createServer((socket) =>
    {
      const decoder = new FrameDecoder()
      // A teardown race can surface as a write error on this socket; it is
      // reported here rather than as an uncaught exception.
      socket.on("error", () => {})

      socket.on("data", (chunk: Buffer) =>
      {
        decoder.feed(chunk)

        for (;;)
        {
          const outcome = decoder.takeFrame()
          if (outcome.status === "need-more") return
          if (outcome.status === "rejected") return

          const decoded = decodeMessage(outcome.frame.payload)
          if (decoded.message === null) continue
          // The fixture answers invocations and cancellations only; the
          // participant announcement and registration are observed, not answered.
          if (decoded.message.kind !== "invoke" && decoded.message.kind !== "cancel") continue

          for (const reply of respond(decoded.message))
          {
            const encoded = encodeMessage(reply)
            if (encoded.payload === null) continue

            const framed = encoder.encode(encoded.payload)
            if (framed.frame !== null) socket.write(framed.frame)
          }
        }
      })
    })

    server.on("error", reject)

    server.listen(0, "127.0.0.1", () =>
    {
      const address = server.address()
      resolve({
        port: typeof address === "object" && address !== null ? address.port : 0,
        close: () => new Promise((done) => server.close(() => done()))
      })
    })
  })

/** The coherent completed result the fixture reports for one request. */
const resultContent = (id: string) => ({
  requestId: id,
  succeeded: true,
  provider: "fixture-provider",
  providerIdentity: "fixture:provider",
  model: "fixture-model",
  text: "Over the wire",
  thinking: "Deliberating",
  finishReason: "stop",
  usage: { reported: true, promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  progress: { reported: true, total: 100, cache: 20, processed: 60, timeMs: 120 },
  toolCalls: [{
    index: 0,
    callId: "call-1",
    functionName: "read_file",
    operation: "filesystem.read",
    operationResolved: true,
    receiver: "",
    arguments: "{\"path\":\"README.md\"}",
    argumentsParsed: true,
    complete: true
  }],
  toolCallCount: 1,
  completeToolCallCount: 1,
  malformedChunkCount: 0,
  locallyEstimated: { elapsedMs: 250, tokensPerSecond: 20 }
})

/** The scripted stream and correlated response for one invocation. */
const chatScript = (invoke: Message): Message[] =>
{
  const id = invoke.id ?? ""
  const streamId = "inference-" + id

  return [
    {
      kind: "stream", streamId, topic: "inference", phase: "begin",
      content: {
        type: "inference", requestId: id,
        provider: "fixture-provider", providerIdentity: "fixture:provider",
        driver: "openai-compatible", model: "fixture-model", contextLimitTokens: 4096
      }
    },
    { kind: "stream", streamId, topic: "inference", phase: "chunk", content: { type: "inference", requestId: id, kind: "submitted" } },
    { kind: "stream", streamId, topic: "inference", phase: "chunk", content: { type: "inference", requestId: id, kind: "thinking", text: "Deliberating" } },
    { kind: "stream", streamId, topic: "inference", phase: "chunk", content: { type: "inference", requestId: id, kind: "content", text: "Over the wire" } },
    {
      kind: "stream", streamId, topic: "inference", phase: "chunk",
      content: { type: "inference", requestId: id, kind: "tool-start", callIndex: 0, callId: "call-1", functionName: "read_file" }
    },
    {
      kind: "stream", streamId, topic: "inference", phase: "chunk",
      content: {
        type: "inference", requestId: id, kind: "tool-complete",
        call: {
          index: 0, callId: "call-1", functionName: "read_file",
          operation: "filesystem.read", operationResolved: true, receiver: "",
          arguments: "{\"path\":\"README.md\"}", argumentsParsed: true, complete: true
        }
      }
    },
    { kind: "stream", streamId, topic: "inference", phase: "chunk", content: { type: "inference", requestId: id, kind: "usage", reported: true, promptTokens: 10, completionTokens: 5, totalTokens: 15 } },
    { kind: "stream", streamId, topic: "inference", phase: "chunk", content: { type: "inference", requestId: id, kind: "finish", reason: "stop" } },
    {
      kind: "stream", streamId, topic: "inference", phase: "end",
      content: { type: "inference", requestId: id, kind: "outcome", settled: true, result: resultContent(id) }
    },
    { kind: "result", id, hasSettlement: true, succeeded: true, resultType: "inference_chat", content: resultContent(id) }
  ]
}

const sampleRequest = (phase: NativeInferencePhase, overrides: Partial<NativeInferenceRequestView> = {}): NativeInferenceRequestView => ({
  requestId: "operator:7",
  prompt: "over the wire",
  requestedProvider: "skynet",
  requestedModel: "",
  provider: "skynet-provider",
  providerIdentity: "skynet:entry",
  driver: "openai-compatible",
  model: "strata-model",
  phase,
  submittedAtMs: Date.now() - 1500,
  elapsedMs: 1500,
  finishedAtMs: 0,
  thinking: "Deliberating",
  response: "",
  toolCalls: [],
  usage: { reported: false, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  prefill: { reported: true, total: 100, cache: 20, processed: 60, timeMs: 120, contextLimitTokens: 4096 },
  estimatedTokensPerSecond: null,
  finishReason: "",
  malformedChunkCount: 0,
  succeeded: false,
  errorMessage: "",
  executed: false,
  ...overrides
})

const sampleView = (
  active: NativeInferenceRequestView | null,
  history: NativeInferenceHistoryEntry[] = [],
  lastSubmissionError = ""
  ): NativeInferenceView => ({
  connected: true,
  active,
  history,
  providers: [],
  lastSubmissionError
})
const startDom = async () =>
{
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true
  })
  const { window } = dom
  Object.defineProperty(globalThis, "window", { value: window, configurable: true, writable: true })
  for (const name of Object.getOwnPropertyNames(window))
  {
    if (!(name in globalThis))
      Object.defineProperty(globalThis, name, { value: Reflect.get(window, name), configurable: true, writable: true })
  }
  const { createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  return { window, createElement, createRoot }
}

test("the inference widget type is registered through the existing widget registry", () =>
{
  const type = new UiFrameworkWidgetRegistry().type("native-engine-inference")
  assert.ok(type, "the inference widget type should be registered")
  assert.equal(type.title, "Native Engine Inference")
  assert.equal(type.category, "Diagnostics")
  assert.equal(type.kind, "custom")
  assert.equal(type.readOnly, true)
})

test("widget renderers dispatch the inference type id and leave other types to the placeholder", () =>
{
  assert.ok(widgetRendererFor("native-engine-inference"), "the inference type should have a canvas renderer")
  assert.equal(widgetRendererFor("widget-one"), undefined)
  assert.equal(widgetRendererFor("unregistered"), undefined)
})

test("the view contract validates observed facts and rejects malformed views", () =>
{
  assert.equal(isNativeInferenceView(sampleView(sampleRequest("streaming"))), true)
  assert.equal(isNativeInferenceRequestView(sampleRequest("settled")), true)

  // A malformed phase, a missing counter shape and a malformed history entry
  // are rejected instead of reaching React rendering.
  assert.equal(isNativeInferenceRequestView({ ...sampleRequest("streaming"), phase: "unknown" }), false)
  assert.equal(isNativeInferenceRequestView({ ...sampleRequest("streaming"), usage: { reported: true } }), false)
  assert.equal(isNativeInferenceRequestView({ ...sampleRequest("streaming"), toolCalls: [{ index: 0 }] }), false)
  assert.equal(isNativeInferenceView({ connected: true, active: null, history: [{ requestId: "x" }], lastSubmissionError: "" }), false)
  assert.equal(isNativeInferenceView({ connected: "yes" }), false)

  // Provider-reported statistics, local estimates and unavailable fields stay
  // distinct; absence is never presented as zero.
  const unavailable = sampleRequest("streaming", {
    usage: { reported: false, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    prefill: { reported: false, total: 0, cache: 0, processed: 0, timeMs: 0, contextLimitTokens: null },
    estimatedTokensPerSecond: null
  })
  assert.equal(prefillPercentage(unavailable), null)
  assert.ok(inferenceStatistics(unavailable).includes("usage not reported"))
  assert.ok(inferenceStatistics(unavailable).includes("prefill not reported"))
  assert.ok(inferenceStatistics(unavailable).includes("throughput unavailable"))
  assert.ok(inferenceStatistics(unavailable).includes("context limit unknown"))

  const reported = sampleRequest("settled", { estimatedTokensPerSecond: 3.3 })
  assert.equal(prefillPercentage(reported), 50)
  assert.ok(inferenceStatistics(reported).includes("3.3 tok/s (local estimate)"))
  assert.equal(nativeInferencePhaseLabel("settled"), "Completed")
  assert.equal(nativeInferencePhaseLabel("cancelled"), "Cancelled")
})

test("a submission without an engine connection or without a prompt is refused explicitly", () =>
{
  const service = new NativeInferenceService()

  const refused = service.submit({ prompt: "over the wire" })
  assert.equal(refused.accepted, false)
  assert.equal(refused.requestId, "")
  assert.match(refused.message, /connection is not established/)
  assert.equal(service.view().lastSubmissionError, refused.message)

  const empty = service.submit({ prompt: "   " })
  assert.equal(empty.accepted, false)
  assert.equal(empty.message, "a prompt is required")
  assert.equal(service.view().lastSubmissionError, empty.message)

  assert.equal(service.view().active, null)
  assert.equal(service.view().history.length, 0)

  service.dispose()
})

test("stream information for a request this service did not originate is not invented", () =>
{
  const client = new NativeProtocolClient({ participant: "fixture-orphan" })
  const service = new NativeInferenceService()

  service.attach(client)

  client.emit("stream", {
    streamId: "inference-orphan:1",
    topic: "inference",
    phase: "chunk",
    content: { type: "inference", requestId: "orphan:1", kind: "content", text: "not ours" }
  })

  assert.equal(service.view().active, null)
  assert.equal(service.view().history.length, 0)

  // Detaching releases the subscription; a later event changes nothing.
  service.detach()

  client.emit("stream", {
    streamId: "inference-orphan:1",
    topic: "inference",
    phase: "chunk",
    content: { type: "inference", requestId: "orphan:1", kind: "content", text: "still not ours" }
  })

  assert.equal(service.view().active, null)

  service.dispose()
})

test("incremental information and the correlated response accumulate through a real protocol connection", async () =>
{
  const fixture = await startFixture(chatScript)
  const client = new NativeProtocolClient({ host: "127.0.0.1", port: fixture.port, participant: "fixture-operator" })
  const service = new NativeInferenceService()

  client.connect()
  service.attach(client)

  assert.equal(await settleUntil(() => client.isConnected(), 5000), true, "the fixture connection is established")

  const submission = service.submit({ prompt: "over the wire", provider: "fixture", model: "fixture-model" })
  assert.equal(submission.accepted, true)
  assert.match(submission.requestId, /^fixture-operator:\d+$/)

  assert.equal(await settleUntil(() => service.view().active?.phase === "settled", 5000), true,
    "the request settles through its correlated response")

  const active = service.view().active
  assert.ok(active !== null, "the settled request remains the current view")
  assert.equal(active.requestId, submission.requestId)
  assert.equal(active.provider, "fixture-provider")
  assert.equal(active.providerIdentity, "fixture:provider")
  assert.equal(active.driver, "openai-compatible")
  assert.equal(active.model, "fixture-model")
  assert.equal(active.thinking, "Deliberating")
  assert.equal(active.response, "Over the wire")
  assert.equal(active.finishReason, "stop")
  assert.equal(active.succeeded, true)
  // Model-generated tool calls are never executed here.
  assert.equal(active.executed, false)
  assert.equal(active.toolCalls.length, 1)
  assert.equal(active.toolCalls[0].operation, "filesystem.read")
  assert.equal(active.toolCalls[0].operationResolved, true)
  assert.equal(active.toolCalls[0].complete, true)
  assert.equal(active.usage.reported, true)
  assert.equal(active.usage.completionTokens, 5)
  assert.equal(active.prefill.reported, true)
  assert.equal(active.prefill.processed, 60)
  assert.equal(active.prefill.contextLimitTokens, 4096)
  assert.ok(active.estimatedTokensPerSecond === null || active.estimatedTokensPerSecond > 0,
    "throughput is an estimate derived only from reported counters, or absent")

  // A second submission moves the first terminal outcome into history.
  const second = service.submit({ prompt: "second request" })
  assert.equal(second.accepted, true)
  assert.notEqual(second.requestId, submission.requestId)

  assert.equal(await settleUntil(() => service.view().history.length === 1, 5000), true,
    "the earlier request's outcome becomes history")

  const view = service.view()
  assert.equal(view.active?.requestId, second.requestId)
  assert.equal(view.history[0].requestId, submission.requestId)
  assert.equal(view.history[0].succeeded, true)
  assert.equal(view.lastSubmissionError, "")

  client.dispose()
  service.dispose()
  await fixture.close()
})

test("cancellation is requested and reported without asserting the outcome", async () =>
{
  const fixture = await startFixture((message) =>
  {
    if (message.kind === "cancel")
      return [{
        kind: "result",
        id: message.id ?? "",
        hasSettlement: true,
        succeeded: false,
        error: { code: "CANCELLED", message: "the request was cancelled", retryable: false, executed: false }
      }]

    const id = message.id ?? ""
    return [{
      kind: "stream",
      streamId: "inference-" + id,
      topic: "inference",
      phase: "begin",
      content: { type: "inference", requestId: id, provider: "fixture-provider", model: "fixture-model" }
    }]
  })

  const client = new NativeProtocolClient({ host: "127.0.0.1", port: fixture.port, participant: "fixture-canceller" })
  const service = new NativeInferenceService()

  client.connect()
  service.attach(client)

  assert.equal(await settleUntil(() => client.isConnected(), 5000), true, "the fixture connection is established")

  const submission = service.submit({ prompt: "cancel me" })
  assert.equal(submission.accepted, true)

  assert.equal(await settleUntil(() => service.view().active?.phase === "streaming", 5000), true,
    "the stream opens before cancellation")

  assert.equal(service.cancel(submission.requestId), true, "the cancellation request is transmitted")

  assert.equal(await settleUntil(() => service.view().active?.phase === "cancelled", 5000), true,
    "the cancellation is reported through its own settlement")

  const active = service.view().active
  assert.equal(active?.succeeded, false)
  assert.equal(active?.executed, false)
  assert.equal(active?.errorMessage, "the request was cancelled")

  client.dispose()
  service.dispose()
  await fixture.close()
})

test("the inference widget renders identity, phase, incremental content, tool calls, statistics, terminal status and history", async () =>
{
  const { window, createElement, createRoot } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)

  const dispatch = (view: NativeInferenceView) =>
    window.dispatchEvent(new window.MessageEvent("message", { data: { type: "moriarty-native-engine-inference-state", data: view } }))

  root.render(createElement(NativeEngineInferenceWidget, { instanceId: "infer-1" }))
  await settle()

  assert.ok(container.textContent?.includes("Awaiting the inference view"), "the widget awaits the inference view")
  assert.equal(container.querySelector('[data-role="active-request"]'), null, "no request is rendered before data arrives")

  dispatch(sampleView(sampleRequest("streaming")))
  await settle()

  assert.equal(container.querySelector('[data-role="request-identity"]')?.textContent, "operator:7")
  assert.equal(container.querySelector('[data-role="request-phase"]')?.textContent, "Streaming")
  assert.ok(container.querySelector('[data-role="prefill-progress"]'), "provider-reported prefill progress renders")
  assert.equal(container.querySelector('[data-role="prefill-progress"]')?.getAttribute("aria-valuenow"), "50")
  assert.ok(container.textContent?.includes("prefill 60 / 100 (cache 20)"))
  assert.ok(container.textContent?.includes("usage not reported"))
  assert.ok(container.textContent?.includes("context limit 4096"))
  assert.ok(container.textContent?.includes("throughput unavailable"))
  assert.ok(container.querySelector('[data-role="inference-cancel"]'), "a running request offers cancellation")
  assert.ok(container.querySelector('[data-role="thinking-content"]'), "incremental thinking is displayed")

  // A settled request shows its coherent response, generated tool calls and terminal status.
  dispatch(sampleView(sampleRequest("settled", {
    response: "Over the wire",
    finishReason: "stop",
    succeeded: true,
    finishedAtMs: Date.now(),
    estimatedTokensPerSecond: 3.3,
    toolCalls: [{
      index: 0, callId: "call-1", functionName: "read_file",
      operation: "filesystem.read", operationResolved: true, receiver: "",
      arguments: "{\"path\":\"README.md\"}", argumentsParsed: true, complete: true, problem: ""
    }]
  })))
  await settle()

  assert.equal(container.querySelector('[data-role="request-phase"]')?.textContent, "Completed")
  assert.ok(container.textContent?.includes("Over the wire"))
  assert.ok(container.textContent?.includes("filesystem.read"))
  assert.ok(container.textContent?.includes("never executed here"))
  assert.ok(container.textContent?.includes("3.3 tok/s (local estimate)"))
  assert.ok(container.textContent?.includes("finish reason stop"))
  assert.equal(container.querySelector('[data-role="inference-cancel"]'), null, "a settled request offers no cancellation")

  // An earlier failed request is history, not current status.
  dispatch(sampleView(null, [{
    requestId: "operator:6",
    succeeded: false,
    cancelled: false,
    errorMessage: "the provider was unavailable",
    elapsedMs: 250,
    finishedAtMs: Date.now()
  }], "the engine connection is not established"))
  await settle()

  assert.equal(container.querySelectorAll("[data-role='history-entry']").length, 1)
  assert.equal(container.querySelector('[data-role="history-status"]')?.textContent, "failed")
  assert.ok(container.textContent?.includes("the provider was unavailable"))
  assert.equal(container.querySelector('[data-role="submission-error"]')?.textContent, "the engine connection is not established")
  assert.equal(container.querySelector('[data-role="active-request"]'), null)

  root.unmount()
  await settle()
  window.close()
})

test("the widget establishes its watch and posts submission and cancellation actions", async () =>
{
  const { window, createElement, createRoot } = await startDom()
  const messages: Array<Record<string, unknown>> = []

  ;(window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => messages.push(message as Record<string, unknown>)
  })

  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)

  root.render(createElement(NativeEngineInferenceWidget, { instanceId: "infer-2" }))
  await settle()

  const watches = messages.filter((message) => message.type === "moriarty-native-engine-inference-watch")
  assert.equal(watches.length, 1, "the widget establishes its subscription")
  assert.equal(watches[0].instanceId, "infer-2")

  // Submission posts the form's current options.
  const submitButton = container.querySelector('[data-role="inference-submit"]') as HTMLElement
  submitButton.click()
  await settle()

  const submissions = messages.filter((message) =>
    message.type === "moriarty-native-engine-inference-action" && message.action === "submit")
  assert.equal(submissions.length, 1, "submission posts one action")
  const options = submissions[0].options as Record<string, unknown>
  assert.equal(options.prompt, "")
  assert.equal(options.includeTools, true)

  // A running request's cancel button posts that request's own identity.
  window.dispatchEvent(new window.MessageEvent("message", {
    data: { type: "moriarty-native-engine-inference-state", data: sampleView(sampleRequest("streaming")) }
  }))
  await settle()

  const cancelButton = container.querySelector('[data-role="inference-cancel"]') as HTMLElement
  assert.ok(cancelButton, "a running request offers cancellation")
  cancelButton.click()
  await settle()

  const cancellations = messages.filter((message) =>
    message.type === "moriarty-native-engine-inference-action" && message.action === "cancel")
  assert.equal(cancellations.length, 1, "cancellation posts one action")
  assert.equal(cancellations[0].requestId, "operator:7")

  root.unmount()
  await settle()

  const unwatches = messages.filter((message) => message.type === "moriarty-native-engine-inference-unwatch")
  assert.equal(unwatches.length, 1, "removal releases the subscription")

  window.close()
})