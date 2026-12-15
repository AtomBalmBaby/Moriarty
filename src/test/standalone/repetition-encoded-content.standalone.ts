/**
 * Encoded payloads are structured data, not deliberation.
 *
 * A Base64 image inside reasoning says nothing about whether the model is
 * looping, so it stays out of linguistic repetition analysis even when it is
 * streamed in pieces, while genuine repetition beside it is still reported and
 * the recovery accounting stays accurate.
 */
import * as assert from "node:assert"
import { test } from "node:test"

import { logger } from "../../common/logger"
import {
  type ChatChunk,
  DEFAULT_REPETITION_CONFIG,
  describeRecovery,
  guard,
  IncrementalRepetitionDetector,
  type InferenceClient,
  type RepetitionConfig,
  type RepetitionReport
} from "../../extension/inference"
import { cancellationAttribution, createInferenceTrace, type InferenceTraceContext,startInferenceRequest } from "../../extension/inference/trace"
import { describeFallback, withTools } from "../../extension/tools/loop"
import type { ToolCall } from "../../extension/tools/protocol"
import type { ToolResult, WorkspaceTools } from "../../extension/tools/workspace"

/** Lower thresholds, so a short scripted reply still crosses them. */
const thresholds = (over: Partial<RepetitionConfig> = {}): RepetitionConfig => ({
  ...DEFAULT_REPETITION_CONFIG,
  minRepeatedUnits: 6,
  minCodeLikeRepeatedUnits: 10,
  minToolArgumentRepeatedUnits: 6,
  minWordRepetitions: 8,
  minRepeatedChars: 24,
  ...over
})

const detector = (config: RepetitionConfig = thresholds()) => new IncrementalRepetitionDetector(config)

const collect = async (stream: AsyncIterable<ChatChunk>) => 
{
  const chunks: ChatChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return { chunks, text: chunks.map((chunk) => chunk.content ?? "").join("") }
}

/** A provider that answers every request with the same reply. */
const repeating = (chunks: ChatChunk[], id = "scripted"): InferenceClient =>
  guard({
    id,
    capabilities: () => ["chat"],
    chat: () => (async function* (): AsyncGenerator<ChatChunk> 
    {
      for (const chunk of chunks) yield chunk
    })()
  } as unknown as InferenceClient)

/** A provider that answers each request with the next scripted reply. */
const scripted = (replies: ChatChunk[][], id = "scripted"): InferenceClient =>
{
  let index = 0
  return guard({
    id,
    capabilities: () => ["chat"],
    chat: () => (async function* (): AsyncGenerator<ChatChunk> 
    {
      for (const chunk of replies[index++] ?? []) yield chunk
    })()
  } as unknown as InferenceClient)
  }

/** Deterministic, well-mixed Base64 characters. */
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const randomBase64 = (characters: number, seed: number): string => 
{
  let state = seed >>> 0
  let out = ""
  for (let i = 0; i < characters; i++) 
  {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    out += alphabet[((t ^ (t >>> 14)) >>> 0) % alphabet.length]
  }
  return out
}

/**
 * A screenshot payload as a model writes it: a `data:` URI, long runs from the
 * flat regions of the image, then varied pixels. Those runs are exactly what the
 * exact-pattern check used to read as repetition.
 */
const imagePayload = (seed = 42): string =>
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgEAAAAJ8lGUAAAAAU0lEQVR4AeJw" +
  "AAAAAAAAAAAAAAAA".repeat(6) +
  randomBase64(700, seed) +
  "AAAAAAAAAAAAAAAA".repeat(4) +
  randomBase64(400, seed + 1)

const inPieces = (payload: string, size: number): string[] => 
{
  const pieces: string[] = []
  for (let offset = 0; offset < payload.length; offset += size) pieces.push(payload.slice(offset, offset + size))
  return pieces
}

const emptyWorkspace = (): WorkspaceTools => 
{
  return { tools: [], orientation: "", run: async () => ({ output: "", summary: "" }) as ToolResult }
}

test("a repetitive Base64 image payload is not read as linguistic repetition", () => 
{
  const payload = imagePayload()
  const watch = detector()
  const found = watch.feed("reasoning", payload)
  assert.equal(found, undefined, found ? `${found.category}/${found.pattern} on ${found.evidence}` : undefined)
  const metrics = watch.metrics()
  assert.equal(metrics.windowChars, 0, "the payload never entered the linguistic window")
  assert.ok(metrics.encodedChars >= payload.length, "the payload was set aside, not analysed")
})

test("an encoded payload split across streamed chunks stays excluded", () => 
{
  const payload = imagePayload()
  for (const size of [1, 7, 16, 64, 180]) 
  {
    const watch = detector()
    let found
    for (const piece of inPieces(payload, size)) 
    {
      found = watch.feed("reasoning", piece)
      if (found) break
    }
    assert.equal(found, undefined, `chunk size ${size} read the payload as repetition`)
    const metrics = watch.metrics()
    assert.equal(metrics.windowChars, 0, `chunk size ${size} let payload characters into the window`)
    assert.ok(metrics.encodedChars >= payload.length, `chunk size ${size} accounted for the whole payload`)
  }
})

test("the data-URI boundary itself may be split across chunks", () => 
{
  // The marker is completed by later chunks, and the body still reads as data.
  const watch = detector()
  const head = imagePayload().slice(0, 24)
  for (const piece of inPieces(head, 3)) watch.feed("reasoning", piece)
  assert.equal(watch.metrics().windowChars, 0, "a marker split across chunks is still recognised")
  assert.ok(watch.metrics().encodedChars >= head.length, "the held marker and body were kept out")
})

test("a bare Base64 payload without a marker is excluded at ordinary chunk sizes", () => 
{
  // No marker to read: the payload carries its own structure, an aligned
  // mixed-case alphabet and then Base64 padding.
  const payload = randomBase64(1024, 99) + "=="
  const watch = detector()
  let found
  for (const piece of inPieces(payload, 120)) 
  {
    found = watch.feed("reasoning", piece)
    if (found) break
  }
  assert.equal(found, undefined, found ? `${found.category}/${found.pattern} on ${found.evidence}` : undefined)
  assert.ok(watch.metrics().encodedChars >= payload.length, "the whole payload was set aside")
})

test("a long alphanumeric token that carries no Base64 structure is still read", () => 
{
  // A hex digest and a single-case token are not image payload, so they stay
  // prose and their repetition is reported instead of being set aside.
  const digest = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
  const digestWatch = detector()
  let digestFound
  for (let index = 0; index < 8 && !digestFound; index++) digestFound = digestWatch.feed("reasoning", `${digest} `)
  assert.ok(digestFound, "the repeated digest was reported")
  assert.equal(digestFound?.category, "exact")

  const tokenWatch = detector()
  let tokenFound
  for (let index = 0; index < 8 && !tokenFound; index++) 
    tokenFound = tokenWatch.feed("reasoning", "a".repeat(32) + " ")
  assert.ok(tokenFound, "the repeated single-case token was reported")
})

test("repetition immediately before and after an encoded payload is still reported", () => 
{
  const payload = imagePayload()
  // A space separates the prose from the payload on either side, as a reply does.
  const unit = "the same line "
  const watch = detector()
  for (let i = 0; i < 5; i++) assert.equal(watch.feed("reasoning", unit), undefined, "the prose alone has not crossed the threshold")
  assert.ok(watch.metrics().windowChars > 0, "the prose before the payload was analysed")
  assert.equal(watch.feed("reasoning", ` ${payload} `), undefined, "the payload itself is not repetition")
  // The payload breaks the consecutive run, so the prose after it is counted on its own.
  let found
  for (let i = 0; i < 6 && !found; i++) found = watch.feed("reasoning", unit)
  assert.ok(found, "genuine repetition after the payload is still reported")
  assert.equal(found?.channel, "reasoning")
  assert.equal(watch.metrics().windowChars, unit.length * 11, "only the prose is in the window")
})

test("genuine discourse-pivot repetition beside an encoded payload is detected", () => 
{
  // Fuzzy corroboration is set out of reach, so only the discourse signal can answer.
  const watch = detector(thresholds({ fuzzySimilarityThreshold: 0.6, minFuzzyOccurrences: 10 }))
  const pivots = [
    "Wait, the current repository state and the task plan need another look.",
    "Actually, the current repository state and the task plan need another look.",
    "Hold on, the current repository state and the task plan need another look.",
    "Alternatively, the current repository state and the task plan need another look.",
    "I need to verify the current repository state and the task plan once more."
  ]
  let found
  for (const pivot of pivots) 
  {
    found = watch.feed("reasoning", `${pivot}\n${imagePayload(7)}\n`)
    if (found) break
  }
  assert.ok(found, "the pivoting loop was detected")
  assert.equal(found?.channel, "reasoning")
  assert.equal(found?.pattern, "discourse-pivot", `the pattern was ${String(found?.pattern)}`)
  assert.ok((found?.repetitions ?? 0) >= 3, "the pivots were counted")
  assert.ok((found?.onsetChars ?? -1) >= 0, "an onset was reported")
})

test("an ABE literal is kept out of the analysis and the call still decodes", async () => 
{
  const dispatched: ToolCall[] = []
  const workspace: WorkspaceTools = {
    tools: [{
      name: "write_file",
      description: "Write a file",
      parameters: [],
      run: async () => ({ output: "written", summary: "written" }) as ToolResult
    }],
    orientation: "",
    run: async (call: ToolCall) => 
    {
      dispatched.push(call)
      return { output: "written", summary: "written" } as ToolResult
    }
  }
  // The same repetitive literal appears in the reasoning beside the call and
  // inside the call's own delimited argument.
  const literal = "aaaaaaaaaaaaaaaa".repeat(12) + "\nbbbbbbbbbbbb"
  const argumentsText = `{"path":"src/a.ts","content":\u27e6${literal}\u27e7}`
  const client = scripted([
    [{ content: "", reasoning: `writing the file now: \u27e6${literal}\u27e7` },
      { content: "", toolCalls: [{ id: "call-1", name: "write_file", arguments: argumentsText }] }],
    [{ content: "done", finishReason: "stop" }]
  ], "abe-script")

  const result = await collect(withTools(client, workspace, {
    mode: "native",
    abe: { enabled: true, preferred: "square", accepted: ["square"] },
    repetition: () => thresholds(),
    maxSteps: 3
  }).chat({ model: "test", messages: [{ role: "user", content: "Write the file." }] }))

  assert.equal(dispatched.length, 1, "the tool was dispatched once, without repetition recovery")
  assert.equal((dispatched[0].args as { content?: string }).content, literal, "the delimited payload decoded unchanged")
  assert.equal((dispatched[0].args as { path?: string }).path, "src/a.ts")
  assert.ok(result.text.length >= 0, "the reply completed")

  const watch = detector()
  assert.equal(watch.feed("reasoning", `\u27e6${literal}\u27e7`), undefined, "a repeated delimited literal is not repetition")
  assert.ok(watch.metrics().encodedChars >= literal.length, "the literal was set aside")
})

test("recovery accounting separates the initial execution, attempts and exhaustion", async () => 
{
  const reports: RepetitionReport[] = []
  let suspended: Error | undefined
  try
  {
    await collect(withTools(repeating([{ content: "b1 ".repeat(14), finishReason: "stop" }]), emptyWorkspace(), {
      mode: "native",
      repetition: () => thresholds({ maxRecoveryAttempts: 2 }),
      onRepetition: (report) => reports.push(report),
      maxSteps: 4
    }).chat({ model: "test", messages: [{ role: "user", content: "Continue." }] }))
  }
  catch (caught)
  {
    suspended = caught as Error
  }
  assert.equal(suspended?.name, "RepetitionRecoverySuspended")
  assert.equal(reports.length, 3)
  assert.deepEqual(reports.map((report) => report.phase), ["recovery", "recovery", "exhausted"])
  assert.deepEqual(reports.map((report) => report.attempt), [1, 2, 2], "an attempt count never passes the bound")
  assert.deepEqual(reports.map((report) => report.occurrence), [1, 2, 3])
  assert.equal(reports[2].recovered, false)
  assert.equal(reports[2].exhausted, true)
  for (const report of reports) assert.ok(report.attempt <= report.maxAttempts, "the count stayed inside the bound")
  const message = suspended?.message ?? ""
  assert.ok(!/3 of 2/.test(message), `the report was contradictory: ${message}`)
  assert.ok(message.includes("2 of 2"), `the exhausted bound was named: ${message}`)
  assert.ok(describeRecovery(reports[0]).includes("recovery attempt 1 of 2"))
  assert.ok(describeRecovery(reports[2]).includes("2 of 2"))
})

test("a repetition fallback is not reported as a reasoning-effort refusal", () => 
{
  const repetition = describeFallback("repetition", "Inference repetition detected")
  assert.ok(!/reasoning effort/i.test(repetition), `the repetition fallback was mislabelled: ${repetition}`)
  assert.ok(/repetition/i.test(repetition))
  assert.ok(/text protocol/.test(describeFallback("tools", "refused")))
  assert.ok(/reasoning effort/.test(describeFallback("reasoning-effort", "unsupported")))
})

test("a repetition-triggered abort names the subsystem that initiated it", () => 
{
  const repetition = new Error("repetition detected in the reasoning channel")
  repetition.name = "RepetitionDetected"
  const attribution = cancellationAttribution(repetition)
  assert.equal(attribution.initiator, "agent-harness")
  assert.equal(attribution.reason, "repetition-detected")
  assert.notEqual(attribution.initiator, "unspecified", "the initiator was left blank")
  assert.equal(cancellationAttribution(new DOMException("Moriarty tool call detected", "AbortError")).reason, "tool-call-detected")
  assert.equal(cancellationAttribution(new DOMException("Request timed out", "TimeoutError")).initiator, "host")
  assert.equal(cancellationAttribution(undefined).initiator, "unspecified", "an unattributed abort still says so")

  const trace: InferenceTraceContext = createInferenceTrace({ operationId: "operation-attribution" })
  const controller = new AbortController()
  const original = { trace: logger.trace, debug: logger.debug, info: logger.info, warn: logger.warn, error: logger.error }
  const records: string[] = []
  const capture = (message: string) => records.push(message)
  logger.trace = capture
  logger.debug = capture
  logger.info = capture
  logger.warn = capture
  logger.error = capture
  let finish: ((state: string, error?: unknown) => void) | undefined
  try
  {
    finish = startInferenceRequest(trace, { provider: "llamacpp", model: "qwen" }, controller.signal)
    controller.abort(repetition)
  }
  finally
  {
    Object.assign(logger, original)
    finish?.("interrupted", repetition)
  }
  const events = records
    .filter((record) => record.startsWith("[Inference] "))
    .map((record) => JSON.parse(record.slice("[Inference] ".length)) as Record<string, unknown>)
  const stopped = events.find((event) => event.event === "request.stream_stopped")
  assert.ok(stopped, "the stream stop was reported")
  assert.equal(stopped?.reason, "repetition-detected", "the reason survived the abort")
  assert.equal(stopped?.initiator, "agent-harness", "the initiating subsystem was preserved")
})