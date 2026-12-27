/**
 * Focused verification for the operator inference interface: the view contract's
 * validation, the service over a real protocol connection, incremental
 * accumulation, coherent settlement, cancellation reporting, bounded history and
 * explicit refusals.
 *
 * The canvas widget that rendered this view was removed with the canvas widget
 * framework; the service, its contract and its protocol transport are unchanged.
 *
 * The executable fixtures below are synthetic test fixtures that speak the
 * protocol's framing and message contract; they are not capability
 * implementations and are labelled as such. Live provider verification is
 * gathered separately.
 */

import assert from "node:assert/strict"
import net from "node:net"
import { test } from "node:test"

import {
  type NativeInferenceHistoryEntry,
  type NativeInferencePhase,
  type NativeInferenceRequestView,
  type NativeInferenceView,
  isNativeInferenceRequestView,
  isNativeInferenceView
} from "../../common/native-engine-inference"
import { NativeInferenceService } from "../../extension/native-engine/inference-service"
import {
  type Message,
  FrameDecoder,
  FrameEncoder,
  NativeProtocolClient,
  decodeMessage,
  encodeMessage
} from "../../native-protocol"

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

test("the view contract validates observed facts and rejects malformed views", () =>
{
  assert.equal(isNativeInferenceView(sampleView(sampleRequest("streaming"))), true)
  assert.equal(isNativeInferenceRequestView(sampleRequest("settled")), true)

  // A malformed phase, a missing counter shape and a malformed history entry
  // are rejected instead of reaching presentation.
  assert.equal(isNativeInferenceRequestView({ ...sampleRequest("streaming"), phase: "unknown" }), false)
  assert.equal(isNativeInferenceRequestView({ ...sampleRequest("streaming"), usage: { reported: true } }), false)
  assert.equal(isNativeInferenceRequestView({ ...sampleRequest("streaming"), toolCalls: [{ index: 0 }] }), false)
  assert.equal(isNativeInferenceView({ connected: true, active: null, history: [{ requestId: "x" }], lastSubmissionError: "" }), false)
  assert.equal(isNativeInferenceView({ connected: "yes" }), false)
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