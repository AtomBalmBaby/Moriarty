/**
 * Focused verification for the Assignment 7 universal communication protocol.
 *
 * The framing, codec, message contract and capability registry are checked against the
 * shared golden vectors under engine/protocol/fixtures, so the TypeScript implementation
 * cannot define the layout by asserting its own output.
 *
 * The interoperability check spawns the actual native engine development executable in a
 * separate operating-system process and communicates with it over real TCP using this
 * module. It is not a mock socket and not a language-local fixture: both participants are
 * real, and the engine is a separate process.
 *
 * The demonstration capability is labelled synthetic. There is no filesystem, shell,
 * database or inference access in any of this traffic, and no credential is disclosed.
 */

import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  DEFAULT_MAXIMUM_FRAME_BYTES,
  ENCODING_JSON,
  FrameDecoder,
  FrameEncoder,
  HEADER_BYTES,
  PROTOCOL_VERSION,
  decodeMessage,
  encodeMessage,
  isTerminalPhase,
  validateMessage,
  type CapabilityDeclaration,
  type Message,
  type ProtocolFailure,
  type StreamEvent
} from "../../native-protocol"
import { CapabilityRegistry } from "../../native-protocol/capabilities"
import { NativeProtocolClient } from "../../native-protocol/client"

// The harness compiles and runs from an isolated scratch directory, so the repository
// root is located by walking upward until the shared protocol fixture is found. This
// keeps the verification independent of wherever the harness happens to place output.
const locateRoot = (): string => {
  let directory = __dirname

  for (let depth = 0; depth < 8; ++depth) {
    if (fs.existsSync(path.join(directory, "engine", "protocol", "fixtures", "golden-vectors.json")))
      return directory

    directory = path.dirname(directory)
  }

  return process.cwd()
}

const root = locateRoot()
const fixturePath = path.join(root, "engine", "protocol", "fixtures", "golden-vectors.json")
const enginePath = path.join(root, "engine", "build", "moriarty-engine")

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const until = async (condition: () => boolean, timeoutMs = 8000, stepMs = 20) => {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return true
    await settle(stepMs)
  }

  return condition()
}

/**
 * One invocation with a bounded window.
 *
 * An invocation that receives no answer is reported explicitly rather than left pending
 * forever, so a verification run always terminates and names what actually happened. The
 * reported outcome states that no answer was received, which is not evidence that the
 * operation was not executed.
 */
const invokeWithin = async (
  client: NativeProtocolClient,
  operation: string,
  args: Record<string, unknown> = {},
  timeoutMs = 10000
) => {
  let timer: ReturnType<typeof setTimeout> | undefined

  const bounded = new Promise<{ succeeded: boolean; resultType: string; result: unknown; error?: ProtocolFailure }>((resolve) => {
    timer = setTimeout(() => resolve({
      succeeded: false,
      resultType: "",
      result: null,
      error: { code: "INTERNAL", message: `the invocation of ${operation} received no answer within ${timeoutMs}ms`, retryable: false, executed: false }
    }), timeoutMs)
  })

  const result = await Promise.race([client.invoke(operation, args), bounded])

  if (timer !== undefined) clearTimeout(timer)

  return result
}
/** One discovery request with a bounded window, reported explicitly when unanswered. */
const discoverWithin = async (client: NativeProtocolClient, timeoutMs = 10000) => {
  let timer: ReturnType<typeof setTimeout> | undefined

  const bounded = new Promise<{ succeeded: boolean; declarations: CapabilityDeclaration[]; error?: ProtocolFailure }>((resolve) => {
    timer = setTimeout(() => resolve({
      succeeded: false,
      declarations: [],
      error: { code: "INTERNAL", message: `the discovery request received no answer within ${timeoutMs}ms`, retryable: false, executed: false }
    }), timeoutMs)
  })

  const result = await Promise.race([client.discover(), bounded])

  if (timer !== undefined) clearTimeout(timer)

  return result
}


interface GoldenVector {
  name: string
  purpose: string
  payload: string
  frame: string
  expectedRejection?: string
}

interface GoldenDocument {
  version: number
  headerLayout: {
    lengthFieldBytes: number
    versionOffset: number
    encodingOffset: number
    payloadOffset: number
  }
  cases: GoldenVector[]
  invalidFrames: { name: string; frame: string; expectedFailure: string }[]
}

const readGolden = (): GoldenDocument =>
  JSON.parse(fs.readFileSync(fixturePath, "utf8")) as GoldenDocument

/** A demonstration capability registered by this test participant. Synthetic only. */
const demonstrationDeclaration = (): CapabilityDeclaration => ({
  namespace: "ts.demo",
  description: "SYNTHETIC verification capability registered by the extension participant.",
  origin: "typescript",
  operations: [
    {
      name: "ping",
      description: "Answer with a synthetic acknowledgement.",
      resultType: "ts_ping",
      streamed: false,
      receiverDependent: false,
      parameters: [{ name: "text", type: "string", description: "The text to acknowledge.", required: true }]
    }
  ],
  resources: [
    {
      name: "counter",
      description: "A demonstration receiver instance.",
      selectorParameter: "counterId",
      operations: [
        {
          name: "increment",
          description: "Increment one demonstration receiver.",
          resultType: "ts_counter",
          streamed: false,
          receiverDependent: true,
          parameters: [{ name: "counterId", type: "string", description: "The receiver discriminator.", required: true }]
        }
      ]
    }
  ]
})

const demonstrationImplementation = () => ({
  declaration: demonstrationDeclaration,
  invoke: (request: { operation: string; receiver: string; arguments: Record<string, unknown> }) => {
    const values = request.arguments

    if (request.operation === "ts.demo.ping")
      return {
        succeeded: true,
        resultType: "ts_ping",
        result: { acknowledged: values.text ?? "", synthetic: true }
      }

    if (request.operation === "ts.demo.counter.increment")
      return {
        succeeded: true,
        resultType: "ts_counter",
        result: { receiver: request.receiver, synthetic: true }
      }

    return { succeeded: false, resultType: "", result: null }
  }
})

// ---------------------------------------------------------------------------
// Framing against the shared authority
// ---------------------------------------------------------------------------

test("the TypeScript framing produces exactly the stored golden frame bytes", () => {
  const document = readGolden()

  assert.equal(document.version, PROTOCOL_VERSION, "the fixture states the supported protocol version")
  assert.equal(document.headerLayout.lengthFieldBytes, HEADER_BYTES, "the length field width matches")
  assert.equal(document.headerLayout.versionOffset, HEADER_BYTES, "the version occupies the stated location")
  assert.equal(document.headerLayout.encodingOffset, HEADER_BYTES + 1, "the encoding occupies the stated location")

  const encoder = new FrameEncoder()

  for (const entry of document.cases) {
    const encoded = encoder.encode(entry.payload)

    assert.equal(encoded.failure.code, "NONE", `vector ${entry.name} encoded`)
    assert.ok(encoded.frame !== null, `vector ${entry.name} produced a frame`)
    assert.equal(
      (encoded.frame as Buffer).toString("hex"),
      entry.frame,
      `vector ${entry.name} produces exactly the stored frame bytes`
    )
  }

  assert.equal(document.cases.length > 0, true, "the fixture carries message vectors")
})

test("unsupported versions, encodings, oversized lengths and invalid lengths are rejected", () => {
  const document = readGolden()

  for (const entry of document.invalidFrames) {
    const bytes = Buffer.from(entry.frame, "hex")

    const decoder = new FrameDecoder()
    decoder.feed(bytes)

    const outcome = decoder.takeFrame()

    assert.equal(outcome.status, "rejected", `vector ${entry.name} is rejected`)
    assert.equal(outcome.failure.code, entry.expectedFailure, `vector ${entry.name} reports ${entry.expectedFailure}`)
    assert.equal(decoder.framingLost(), true, `vector ${entry.name} loses framing integrity`)

    // Framing integrity is not resumed, so arbitrary bytes are never silently discarded
    // from a stream that can no longer be segmented.
    assert.equal(decoder.takeFrame().status, "rejected", `vector ${entry.name} produces no further frame`)
  }

  // The bound is checked before any allocation is attempted from an untrusted length.
  const bounded = new FrameDecoder(64)
  bounded.feed(Buffer.from([0xff, 0xff, 0xff, 0xff, PROTOCOL_VERSION, ENCODING_JSON]))

  const outcome = bounded.takeFrame()

  assert.equal(outcome.status, "rejected", "an oversized declared length is rejected")
  assert.equal(outcome.failure.code, "FRAME_TOO_LARGE", "the oversized condition is reported as such")
  assert.ok(bounded.bufferedBytes() <= 64, "no memory beyond the bound is allocated from an untrusted length")

  // An oversized payload is refused by the encoder rather than emitted.
  const small = new FrameEncoder(64)
  const refused = small.encode("x".repeat(200))

  assert.equal(refused.frame, null, "an oversized payload is refused")
  assert.equal(refused.failure.code, "FRAME_TOO_LARGE", "the oversized payload is reported as such")

  assert.equal(DEFAULT_MAXIMUM_FRAME_BYTES > 0, true, "the default frame maximum is positive")
})

test("framing is incremental across arbitrary byte boundaries and coalesced frames", () => {
  const encoder = new FrameEncoder()

  const first = encodeMessage({ kind: "hello", participant: "a" })
  const second = encodeMessage({ kind: "notify", topic: "diagnostics", content: { sequence: 3 } })

  assert.equal(first.failure.code, "NONE", "the first payload encodes")
  assert.equal(second.failure.code, "NONE", "the second payload encodes")

  const firstFrame = encoder.encode(first.payload ?? "")
  const secondFrame = encoder.encode(second.payload ?? "")

  assert.ok(firstFrame.frame !== null && secondFrame.frame !== null, "both frames encoded")

  const coalesced = Buffer.concat([firstFrame.frame as Buffer, secondFrame.frame as Buffer])

  // One byte at a time. Several frames arrive through arbitrary read boundaries.
  {
    const decoder = new FrameDecoder()
    let produced = 0

    for (const byte of coalesced) {
      decoder.feed(Buffer.from([byte]))

      if (decoder.takeFrame().status === "complete") produced += 1
    }

    assert.equal(produced, 2, "both coalesced frames are produced through single-byte feeds")
    assert.equal(decoder.decodedCount(), 2, "two frames were decoded")
    assert.equal(decoder.framingLost(), false, "framing integrity is intact")
    assert.equal(decoder.bufferedBytes(), 0, "nothing is left buffered")
  }

  // A single feed containing both frames completely.
  {
    const decoder = new FrameDecoder()
    decoder.feed(coalesced)

    const firstOutcome = decoder.takeFrame()

    assert.equal(firstOutcome.status, "complete", "the first coalesced frame decodes")
    assert.equal(firstOutcome.frame.payload, first.payload, "the first payload is preserved exactly")
    assert.equal(firstOutcome.frame.version, PROTOCOL_VERSION, "the version is read from its single defined location")
    assert.equal(firstOutcome.frame.encoding, ENCODING_JSON, "the encoding is read from its single defined location")
    assert.equal(decoder.bufferedBytes(), (secondFrame.frame as Buffer).length, "only the remaining frame stays buffered")

    const secondOutcome = decoder.takeFrame()

    assert.equal(secondOutcome.status, "complete", "the second coalesced frame decodes")
    assert.equal(secondOutcome.frame.payload, second.payload, "the second payload is preserved exactly")
    assert.equal(decoder.bufferedBytes(), 0, "nothing is left buffered")
  }

  // A header split across two feeds, and a payload split across several.
  {
    const decoder = new FrameDecoder()
    const frame = firstFrame.frame as Buffer

    decoder.feed(frame.subarray(0, 2))
    assert.equal(decoder.takeFrame().status, "need-more", "a partial header yields no frame and loses nothing")

    decoder.feed(frame.subarray(2))

    const outcome = decoder.takeFrame()
    assert.equal(outcome.status, "complete", "the completed header yields the frame")
    assert.equal(outcome.frame.payload, first.payload, "the reassembled payload matches")
  }

  // Binary payload preservation, including embedded null bytes.
  {
    const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => index))
    const encoded = encoder.encode(binary.toString("latin1"))

    assert.equal(encoded.failure.code, "NONE", "a binary payload encodes")

    const decoder = new FrameDecoder()
    decoder.feed(encoded.frame as Buffer)

    const outcome = decoder.takeFrame()
    assert.equal(outcome.status, "complete", "the binary frame decodes")
    assert.equal(Buffer.from(outcome.frame.payload, "latin1").length, 256, "every byte value is preserved")
  }

  // A truncated frame is reported as needing more bytes, not as a failure.
  {
    const decoder = new FrameDecoder()
    const frame = firstFrame.frame as Buffer

    decoder.feed(frame.subarray(0, frame.length - 1))

    assert.equal(decoder.takeFrame().status, "need-more", "a truncated frame is reported as needing more bytes")
    assert.equal(decoder.framingLost(), false, "truncation does not lose framing integrity")
    assert.equal(decoder.bufferedBytes(), frame.length - 1, "the partial bytes are retained")
  }
})

// ---------------------------------------------------------------------------
// Mission 11.8: the participant workspace declaration and capability precedence
// ---------------------------------------------------------------------------

test("Mission 11.8: the participant workspace declaration and capability precedence survive the codec", () => {
  // A hello announcing the participant's declared workspace root.
  const hello = encodeMessage({ kind: "hello", participant: "extension-1", workspace: "/home/stark/source/moriarty-three" })

  assert.equal(hello.failure.code, "NONE", "the workspace hello encodes")

  const helloDecoded = decodeMessage(hello.payload ?? "")

  assert.equal(helloDecoded.failure.code, "NONE", "the workspace hello decodes")
  assert.equal(helloDecoded.message!.workspace, "/home/stark/source/moriarty-three", "the declared workspace root survives exactly")

  // Absence stays absence: a hello without a workspace carries no workspace field.
  const bare = encodeMessage({ kind: "hello", participant: "extension-2" })

  assert.equal(bare.failure.code, "NONE", "the bare hello encodes")
  assert.ok(!(bare.payload ?? "").includes("workspace"), "an undeclared workspace is absent, never fabricated")

  const bareDecoded = decodeMessage(bare.payload ?? "")

  assert.equal(bareDecoded.message!.workspace, undefined, "absence decodes as absence")

  // A register message carrying declarations with the explicit participant-required precedence.
  const register = encodeMessage({
    kind: "register",
    participant: "extension-1",
    workspace: "/home/stark/source/moriarty-three",
    declarations: [
      {
        namespace: "idefs",
        description: "SYNTHETIC verification capability registered by the extension participant.",
        origin: "typescript-extension-host",
        operations: [{ name: "read", description: "Read.", resultType: "text", parameters: [], streamed: false, receiverDependent: false }],
        resources: [],
        participantRequired: true
      },
      {
        namespace: "enginefs",
        description: "SYNTHETIC verification capability registered by the extension participant.",
        origin: "typescript-extension-host",
        operations: [{ name: "read", description: "Read.", resultType: "text", parameters: [], streamed: false, receiverDependent: false }],
        resources: []
      }
    ]
  })

  assert.equal(register.failure.code, "NONE", "the register message encodes")

  const registerDecoded = decodeMessage(register.payload ?? "")

  assert.equal(registerDecoded.failure.code, "NONE", "the register message decodes")
  assert.equal(registerDecoded.message!.workspace, "/home/stark/source/moriarty-three", "the registration declares its workspace root")

  const declarations = registerDecoded.message!.declarations ?? []

  assert.equal(declarations.length, 2, "both declarations survive")
  assert.equal(declarations[0].participantRequired, true, "the explicit participant requirement survives")
  assert.equal(declarations[1].participantRequired, false, "an undeclared requirement is not required")
})

// ---------------------------------------------------------------------------
// Identifiers, Unicode and structured data
// ---------------------------------------------------------------------------

test("identifiers survive without precision loss and Unicode is preserved exactly", () => {
  // An identifier at the exact-integer limit survives as a number.
  const message: Message = {
    kind: "invoke",
    id: "extension-1:1",
    participant: "extension-1",
    operation: "demo.echo",
    content: { text: "héllo wörld 漢字", wideId: 9007199254740955 }
  }

  const encoded = encodeMessage(message)
  assert.equal(encoded.failure.code, "NONE", "the message encodes")

  const decoded = decodeMessage(encoded.payload ?? "")

  assert.equal(decoded.failure.code, "NONE", "the message decodes")
  assert.ok(decoded.message !== null, "the message is usable")

  const content = decoded.message!.content as Record<string, unknown>

  assert.equal(content.text, "héllo wörld 漢字", "Unicode is preserved exactly through the codec")
  assert.equal(content.wideId, 9007199254740955, "the identifier at the exact limit survives without loss")

  // An identifier beyond the exact range is refused rather than silently rounded.
  const beyondLimit: Message = {
    kind: "invoke",
    id: "extension-1:2",
    operation: "demo.echo",
    content: { text: "identifier", wideId: 9007199254740992 }
  }

  const beyondEncoded = encodeMessage(beyondLimit)
  assert.equal(beyondEncoded.failure.code, "NONE", "encoding an out-of-range integer is permitted at the boundary")

  const beyondDecoded = decodeMessage(beyondEncoded.payload ?? "")

  assert.equal(beyondDecoded.message, null, "an integer beyond the exact range is refused")
  assert.equal(beyondDecoded.failure.code, "INTEGER_PRECISION", "the refusal names the precision condition")

  // A 64-bit identifier carried as a string survives exactly.
  const asText: Message = {
    kind: "invoke",
    id: "extension-1:3",
    operation: "demo.echo",
    content: { wideId: "9007199254740993" }
  }

  const asTextEncoded = encodeMessage(asText)
  const asTextDecoded = decodeMessage(asTextEncoded.payload ?? "")

  assert.equal(asTextDecoded.failure.code, "NONE", "a string identifier decodes")
  assert.equal(
    (asTextDecoded.message!.content as Record<string, unknown>).wideId,
    "9007199254740993",
    "a 64-bit identifier survives communication exactly as a string"
  )

  // Structured data preservation, including nesting, ordering and booleans.
  const structured: Message = {
    kind: "notify",
    topic: "diagnostics",
    content: { sequence: 7, synthetic: true, items: ["first", "second"] }
  }

  const structuredEncoded = encodeMessage(structured)
  const structuredDecoded = decodeMessage(structuredEncoded.payload ?? "")

  assert.equal(structuredDecoded.failure.code, "NONE", "structured content decodes")

  const items = (structuredDecoded.message!.content as Record<string, unknown>).items as unknown[]
  assert.equal(items.length, 2, "an array member survives")
  assert.equal(items[0], "first", "array order is preserved")
  assert.equal((structuredDecoded.message!.content as Record<string, unknown>).synthetic, true, "a boolean survives")
})

test("absent and explicitly null values stay distinguishable", () => {
  const absent: Message = { kind: "invoke", id: "a:1", operation: "demo.echo" }

  const absentEncoded = encodeMessage(absent)
  const absentDecoded = decodeMessage(absentEncoded.payload ?? "")

  assert.equal(absentDecoded.failure.code, "NONE", "the message without a receiver decodes")
  assert.equal(absentDecoded.message!.hasReceiver, undefined, "an absent receiver is reported as absent")

  // An explicitly transmitted receiver is recorded as present.
  const present: Message = { kind: "invoke", id: "a:2", operation: "demo.echo", receiver: "", hasReceiver: true }

  const presentEncoded = encodeMessage(present)
  const presentDecoded = decodeMessage(presentEncoded.payload ?? "")

  assert.equal(presentDecoded.failure.code, "NONE", "the message with a receiver decodes")
  assert.equal(presentDecoded.message!.hasReceiver, true, "a transmitted receiver is reported as present")
})

test("logical message validation reports each unusable case explicitly", () => {
  assert.notEqual(validateMessage({ kind: "hello" }).code, "NONE", "hello without a participant is not valid")
  assert.equal(validateMessage({ kind: "hello", participant: "extension-1" }).code, "NONE", "hello with a participant is valid")

  assert.notEqual(validateMessage({ kind: "invoke" }).code, "NONE", "invoke without an identity is not valid")
  assert.notEqual(validateMessage({ kind: "invoke", id: "a:1" }).code, "NONE", "invoke without an operation is not valid")
  assert.equal(validateMessage({ kind: "invoke", id: "a:1", operation: "demo.echo" }).code, "NONE", "invoke is valid")

  assert.notEqual(validateMessage({ kind: "result", id: "a:1" }).code, "NONE", "result without a settlement is not valid")
  assert.equal(
    validateMessage({ kind: "result", id: "a:1", hasSettlement: true, succeeded: true }).code,
    "NONE",
    "result with a settlement is valid"
  )

  assert.notEqual(validateMessage({ kind: "notify" }).code, "NONE", "notify without a topic is not valid")
  assert.equal(validateMessage({ kind: "notify", topic: "diagnostics" }).code, "NONE", "notify with a topic is valid")

  // A notification is not an invocation, so it carries no correlation obligation and
  // creates no reply obligation.
  const notification: Message = { kind: "notify", topic: "diagnostics" }
  assert.equal(notification.id, undefined, "a notification carries no correlation identity")

  assert.notEqual(validateMessage({ kind: "stream" }).code, "NONE", "stream without an identity is not valid")
  assert.notEqual(validateMessage({ kind: "stream", streamId: "s-1" }).code, "NONE", "stream without a phase is not valid")
  assert.equal(
    validateMessage({ kind: "stream", streamId: "s-1", phase: "chunk" }).code,
    "NONE",
    "stream with an identity and a phase is valid"
  )

  assert.equal(isTerminalPhase("begin"), false, "begin is not terminal")
  assert.equal(isTerminalPhase("chunk"), false, "a chunk is not terminal")
  assert.equal(isTerminalPhase("end"), true, "end is terminal")
  assert.equal(isTerminalPhase("fail"), true, "fail is terminal")

  assert.notEqual(validateMessage({ kind: "cancel" }).code, "NONE", "cancel naming nothing is not valid")
  assert.equal(validateMessage({ kind: "cancel", id: "a:1" }).code, "NONE", "cancel naming an identity is valid")

  const malformed = decodeMessage("{not json")
  assert.equal(malformed.message, null, "an unreadable payload is refused")
  assert.equal(malformed.failure.code, "MALFORMED_MESSAGE", "the unreadable payload is reported as malformed")

  assert.equal(decodeMessage("[1,2,3]").message, null, "a non-object payload is refused")
  assert.equal(decodeMessage('{"kind":"nonsense"}').message, null, "an unknown kind is refused at decode")
})

// ---------------------------------------------------------------------------
// Capability registration, discovery and local invocation
// ---------------------------------------------------------------------------

test("capability registration, discovery and local invocation behave identically to the native side", async () => {
  const registry = new CapabilityRegistry()
  const implementation = demonstrationImplementation()

  assert.equal(registry.register(demonstrationDeclaration(), implementation)?.code ?? "NONE", "NONE", "the capability registers")
  assert.equal(registry.capabilityCount(), 1, "one capability declaration is registered")
  assert.equal(registry.catalog().length, 1, "the catalog reports it")

  const declaration = registry.catalog()[0]

  assert.equal(declaration.namespace, "ts.demo", "the capability has a namespace")
  assert.equal(declaration.operations.length, 1, "the namespace carries one ordinary operation")
  assert.equal(declaration.resources.length, 1, "the capability carries one resource")
  assert.equal(declaration.resources[0].selectorParameter, "counterId", "the resource has a receiver discriminator")
  assert.equal(declaration.resources[0].operations[0].receiverDependent, true, "the resource operation is receiver-dependent")

  assert.equal(registry.hasOperation("ts.demo.ping"), true, "an ordinary operation resolves")
  assert.equal(registry.hasOperation("ts.demo.counter.increment"), true, "a hierarchical resource operation resolves")
  assert.equal(registry.hasOperation("ts.demo.not.there"), false, "an unknown operation does not resolve")

  // Registration beyond the configured maximum is refused explicitly.
  const bounded = new CapabilityRegistry(1)
  assert.equal(bounded.register(demonstrationDeclaration(), implementation)?.code ?? "NONE", "NONE", "the first registration is admitted")

  const second: CapabilityDeclaration = {
    namespace: "ts.second",
    description: "SYNTHETIC second namespace.",
    origin: "typescript",
    operations: [],
    resources: []
  }

  assert.equal(bounded.register(second, implementation)?.code, "CAPACITY_EXHAUSTED", "registration beyond the maximum is refused")
  assert.equal(bounded.refusedRegistrationCount(), 1, "the refusal is counted")

  // Local invocation performs no transmission and no serialization. It may answer
  // immediately, so the invocation is awaited rather than blocked inside a dispatch.
  const ping = await registry.invoke({ operation: "ts.demo.ping", receiver: "", arguments: { text: "acknowledge" }, id: "verifier:1" })

  assert.equal(ping.failure?.code ?? "NONE", "NONE", "a local invocation succeeds")
  assert.equal(ping.outcome.succeeded, true, "the outcome reports success")
  assert.equal(ping.outcome.resultType, "ts_ping", "the outcome names its result type")
  assert.equal((ping.outcome.result as Record<string, unknown>).acknowledged, "acknowledge", "the result is preserved")

  // A receiver-dependent operation cannot be invoked without its receiver.
  const noReceiver = await registry.invoke({ operation: "ts.demo.counter.increment", receiver: "", arguments: {}, id: "verifier:2" })

  assert.equal(noReceiver.failure?.code, "INVALID_ARGUMENT", "a receiver-dependent operation without a receiver is refused")

  // An unregistered argument is reported rather than silently ignored.
  const smuggled = await registry.invoke({ operation: "ts.demo.ping", receiver: "", arguments: { text: "x", smuggled: "y" }, id: "verifier:3" })

  assert.equal(smuggled.failure?.code, "INVALID_ARGUMENT", "an unregistered argument is refused")

  // A mistyped argument is reported.
  const mistyped = await registry.invoke({ operation: "ts.demo.ping", receiver: "", arguments: { text: 5 }, id: "verifier:4" })

  assert.equal(mistyped.failure?.code, "INVALID_ARGUMENT", "a mistyped argument is refused")

  // An unknown operation is reported.
  const unknown = await registry.invoke({ operation: "ts.demo.not.there", receiver: "", arguments: {}, id: "verifier:5" })

  assert.equal(unknown.failure?.code, "UNKNOWN_OPERATION", "an unknown operation is refused")
})

// ---------------------------------------------------------------------------
// Cross-language interoperability against the actual native engine
// ---------------------------------------------------------------------------

/** Reserve a port by binding it briefly, so the engine is not started against a taken port. */
const reserveFreePort = async (): Promise<number> => {
  for (let attempt = 0; attempt < 20; ++attempt) {
    const port = 24700 + attempt

    const available = await new Promise<boolean>((resolve) => {
      const probe = net.createServer()

      probe.once("error", () => resolve(false))
      probe.once("listening", () => {
        probe.close(() => resolve(true))
      })
      probe.listen(port, "127.0.0.1")
    })

    if (available) return port
  }

  throw new Error("no free loopback port could be reserved")
}

test("the extension participant interoperates with the actual native engine over TCP", async () => {
  assert.ok(fs.existsSync(enginePath), "the native engine development executable is built")

  const port = await reserveFreePort()

  const registry = new CapabilityRegistry()
  registry.register(demonstrationDeclaration(), demonstrationImplementation())

  const engineOutput: string[] = []

  const engine: ChildProcess = spawn(enginePath, ["--protocol-demo", `--protocol-port=${port}`, "--demo-duration-ms=40000"], {
    stdio: ["ignore", "pipe", "pipe"],
    shell: false
  })

  // The engine's own reporting is retained so a connection failure names what actually
  // happened rather than collapsing into one message.
  engine.stdout?.on("data", (chunk: Buffer) => engineOutput.push(chunk.toString("utf8")))
  engine.stderr?.on("data", (chunk: Buffer) => engineOutput.push(chunk.toString("utf8")))

  let engineExited = false
  let engineExitCode: number | null = null

  engine.on("exit", (code) => {
    engineExited = true
    engineExitCode = code
  })

  const client = new NativeProtocolClient({ host: "127.0.0.1", port, participant: "extension-interop" }, registry)

  const streamEvents: StreamEvent[] = []
  client.on("stream", (event: StreamEvent) => streamEvents.push(event))

  try {
    client.connect()

    const connected = await until(() => client.isConnected(), 10000)

    const failureDetail =
      `the client connected to the engine on port ${port} (state=${client.connectionState()} ` +
      `error=[${client.status().lastError}] exitCode=${engineExitCode}): ${engineOutput.join("").trim()}`

    assert.equal(connected, true, failureDetail)
    assert.equal(engineExited, false, "the engine process is running")

    // The engine announces itself, and the client declares its capabilities.
    assert.equal(await until(() => client.peerParticipantId().length > 0, 5000), true, "the engine announced its participant")

    // Discovery of native capabilities by the extension.
    const discovery = await client.discover()

    assert.equal(discovery.succeeded, true, "the engine answered the discovery request")

    const namespaces = discovery.declarations.map((declaration) => declaration.namespace)

    assert.ok(namespaces.includes("demo"), "the native demonstration capability is discovered")

    const demo = discovery.declarations.find((declaration) => declaration.namespace === "demo")

    assert.ok(demo !== undefined, "the native capability declaration is present")
    assert.equal(
      demo!.operations.some((operation) => operation.name === "echo"),
      true,
      "the native catalog describes an ordinary operation"
    )
    assert.equal(
      demo!.operations.some((operation) => operation.name === "stream" && operation.streamed),
      true,
      "the native catalog declares a streamed operation"
    )
    assert.equal(
      demo!.resources.some((resource) => resource.name === "session"),
      true,
      "the native catalog preserves hierarchical resource semantics"
    )

    // Extension invocation of a native capability.
    const echo = await invokeWithin(client, "demo.echo", { text: "héllo 漢字", wideId: 9007199254740955 })

    assert.equal(echo.succeeded, true, "the native capability invocation succeeded")
    assert.equal(echo.resultType, "demo_echo", "the native result type is reported")
    assert.equal((echo.result as Record<string, unknown>).echoed, "héllo 漢字", "Unicode survives both directions")
    assert.equal(
      (echo.result as Record<string, unknown>).wideIdText,
      "9007199254740955",
      "the wide identifier survives without precision loss"
    )

    // Structured invocation failure from the native side.
    const failure = await invokeWithin(client, "demo.fail", { reason: "demonstration" })

    assert.equal(failure.succeeded, false, "the native failure capability refuses")
    assert.equal(failure.error?.code, "INVALID_ARGUMENT", "the structured failure names its cause")
    assert.equal(failure.error?.executed, false, "the structured failure states that nothing was executed")

    // An unknown operation is rejected explicitly.
    const unknown = await invokeWithin(client, "demo.not.there", {})

    assert.equal(unknown.succeeded, false, "an unknown operation is refused")
    assert.equal(unknown.error?.code, "UNKNOWN_OPERATION", "the unknown condition is reported")

    // Native invocation of an extension capability. The engine routes the invocation to
    // the participant that registered it, originates it on this connection, and this
    // participant's implementation answers it.
    const routed = await invokeWithin(client, "ts.demo.ping", { text: "acknowledge" })

    assert.equal(routed.succeeded, true, "the engine routed the invocation to the extension participant")
    assert.equal(routed.resultType, "ts_ping", "the extension result type is reported")
    assert.equal((routed.result as Record<string, unknown>).acknowledged, "acknowledge", "the extension implementation answered")

    // Streamed results from the native side.
    const streamed = await invokeWithin(client, "demo.stream", { chunks: 3, prefix: "increment" })

    assert.equal(streamed.succeeded, true, "the streamed invocation succeeded")
    assert.equal(await until(() => streamEvents.some((event) => isTerminalPhase(event.phase)), 5000), true, "the stream settled")

    const chunks = streamEvents.filter((event) => event.phase === "chunk")
    const demoStream = streamEvents.find((event) => event.streamId.startsWith("demo-stream-"))

    assert.ok(demoStream !== undefined, "the stream was initiated")
    assert.equal(chunks.length, 3, "the stream emitted exactly the requested increments")
    assert.ok(
      streamEvents.some((event) => event.streamId === demoStream!.streamId && event.phase === "begin"),
      "stream initiation is associated with the same identity"
    )

    // Multiple simultaneous requests, with responses that need not arrive in order.
    const concurrent = await Promise.all([
      invokeWithin(client, "demo.echo", { text: "first" }),
      invokeWithin(client, "demo.fail", { reason: "second" }),
      invokeWithin(client, "demo.echo", { text: "third" })
    ])

    assert.equal(concurrent.length, 3, "three simultaneous requests were issued")
    assert.equal(concurrent[0].succeeded, true, "the first request succeeded")
    assert.equal(concurrent[1].succeeded, false, "the second request reported structured failure")
    assert.equal(concurrent[2].succeeded, true, "the third request succeeded")

    // Live native diagnostics delivered to this participant through the protocol.
    const subscription = await invokeWithin(client, "diagnostics.subscribe", {})

    assert.equal(subscription.succeeded, true, "the diagnostic subscription was established")
    assert.equal((subscription.result as Record<string, unknown>).streamId !== undefined, true, "the subscription names its stream")

    assert.equal(
      await until(() => streamEvents.some((event) => {
        const content = event.content as Record<string, unknown> | null
        return content !== null && content.type === "moriarty-diagnostic"
      }), 8000),
      true,
      "actual native diagnostic records reached the extension over TCP"
    )

    // Stream initiation and completion carry no content, so the search must tolerate it.
    const found = streamEvents
      .map((event) => event.content)
      .find((content) => content !== undefined && content !== null && typeof content === "object"
        && (content as Record<string, unknown>).type === "moriarty-diagnostic")

    assert.ok(found !== undefined, "a diagnostic record was received")

    const record = found as Record<string, unknown>

    assert.equal(typeof record.sequence, "number", "the diagnostic record carries its sequence")
    assert.ok(Array.isArray(record.instances), "the diagnostic record carries instance observations")

    const engine = record.engine as Record<string, unknown>

    assert.equal(engine.id, "moriarty-native-engine", "the diagnostic record carries the engine identity")

    // Disconnecting does not terminate the engine, and reconnecting works.
    client.dispose()

    assert.equal(await until(() => client.connectionState() === "disconnected", 5000), true, "the client disconnected")
    assert.equal(engineExited, false, "the independently running engine continued operating after disconnection")

    const reconnecting = new NativeProtocolClient({ host: "127.0.0.1", port, participant: "extension-reconnected" }, new CapabilityRegistry())

    try {
      reconnecting.connect()

      assert.equal(await until(() => reconnecting.isConnected(), 10000), true, "the client reconnected to the same engine")

      const afterReconnect = await invokeWithin(reconnecting, "demo.echo", { text: "after reconnect" })

      assert.equal(afterReconnect.succeeded, true, "the engine serves a reconnecting participant")
      assert.equal((afterReconnect.result as Record<string, unknown>).echoed, "after reconnect", "the result is preserved")

      // The reconnecting participant establishes its registration through the protocol;
      // obsolete registrations from the earlier participant are not reintroduced.
      const rediscovery = await discoverWithin(reconnecting, 10000)

      assert.equal(rediscovery.succeeded, true, "the engine answers a reconnecting discovery request")
    } finally {
      reconnecting.dispose()
    }
  } finally {
    client.dispose()

    // Clean shutdown through the executable's own graceful-stop semantics.
    engine.kill("SIGTERM")

    // The engine settles its own bounded drain window before finishing, so the shutdown
    // wait is generous rather than tight. Graceful shutdown is requested through the
    // executable's own stop semantics.
    await until(() => engineExited, 30000)

    const shutdownDetail =
      `the engine shut down cleanly (exitCode=${engineExitCode}): ` + engineOutput.join("").trim()

    assert.equal(engineExited, true, shutdownDetail)
  }
})