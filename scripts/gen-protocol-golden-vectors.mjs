//
// Generate the shared protocol golden vectors.
//
// These vectors are the shared authority that both the native C++ implementation and
// the TypeScript implementation interpret the same bytes identically. The frame bytes
// are computed once here and stored, so neither implementation can define the layout by
// asserting its own output.
//
// Usage: node scripts/gen-protocol-golden-vectors.mjs
//
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const outputDirectory = path.join(root, "engine", "protocol", "fixtures")
const outputPath = path.join(outputDirectory, "golden-vectors.json")

const protocolVersion = 1
const encodingJson = 1
const headerBytes = 4

// The frame layout, stated explicitly: a fixed-width unsigned 32-bit length in network
// byte order, then the protocol version byte, then the encoding identifier byte, then the
// encoded payload. The length counts everything after it, so it equals 2 + payload bytes.
const frame = (payload) => {
  const payloadBytes = Buffer.from(payload, "utf8")
  const regionLength = payloadBytes.length + 2
  const head = Buffer.alloc(headerBytes)
  head.writeUInt32BE(regionLength, 0)
  return Buffer.concat([head, Buffer.from([protocolVersion, encodingJson]), payloadBytes]).toString("hex")
}

const cases = [
  {
    name: "hello",
    purpose: "A participant announces its identity.",
    payload: JSON.stringify({ kind: "hello", participant: "extension-1" })
  },
  {
    name: "invoke-with-unicode-and-wide-identifier",
    purpose:
      "Unicode is preserved exactly and a wide identifier at the exact-integer limit is carried as a number.",
    payload: JSON.stringify({
      kind: "invoke",
      id: "extension-1:1",
      operation: "demo.echo",
      content: { text: "héllo wörld 漢字 — «quoted»\n\ttab", wideId: 9007199254740955 }
    })
  },
  {
    name: "result-with-unicode",
    purpose: "A correlated successful response carrying Unicode content.",
    payload: JSON.stringify({
      kind: "result",
      id: "extension-1:1",
      ok: true,
      resultType: "demo_echo",
      content: { echoed: "héllo wörld 漢字 — «quoted»\n\ttab", length: 32, wideIdText: "9007199254740955", synthetic: true }
    })
  },
  {
    name: "structured-failure",
    purpose: "A correlated failure whose cause and execution status are explicit.",
    payload: JSON.stringify({
      kind: "result",
      id: "extension-1:2",
      ok: false,
      error: { code: "INVALID_ARGUMENT", message: "the demonstration capability refuses this", retryable: false, executed: false }
    })
  },
  {
    name: "notification",
    purpose: "An occurrence with no reply obligation.",
    payload: JSON.stringify({ kind: "notify", topic: "diagnostics", content: { sequence: 7, synthetic: true } })
  },
  {
    name: "stream-chunk",
    purpose: "Incremental information associated with a stream identity.",
    payload: JSON.stringify({
      kind: "stream",
      streamId: "demo-stream-1",
      topic: "demo",
      phase: "chunk",
      content: { index: 0, text: "increment 0", synthetic: true }
    })
  },
  {
    name: "cancellation-request",
    purpose: "A cancellation request, which establishes nothing about the outcome.",
    payload: JSON.stringify({ kind: "cancel", id: "extension-1:1" })
  },
  {
    name: "capability-registration",
    purpose: "A hierarchical capability declaration, including a resource with a selector.",
    payload: JSON.stringify({
      kind: "register",
      participant: "extension-1",
      declarations: [
        {
          namespace: "ts.demo",
          description: "SYNTHETIC verification capability registered by the extension.",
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
        }
      ]
    })
  },
  {
    name: "identifier-as-string",
    purpose:
      "A 64-bit identifier beyond the exact-integer limit carried as a string, so it survives without precision loss.",
    payload: JSON.stringify({
      kind: "invoke",
      id: "extension-1:4",
      operation: "demo.echo",
      content: { text: "identifier", wideId: "9007199254740993" }
    })
  },
  {
    name: "integer-beyond-exact-range",
    purpose:
      "An integer beyond the exact-integer limit carried as a number. Both implementations must refuse it rather than round it.",
    payload: JSON.stringify({
      kind: "invoke",
      id: "extension-1:5",
      operation: "demo.echo",
      content: { text: "identifier", wideId: 9007199254740993 }
    }),
    expectedRejection: "INTEGER_PRECISION"
  },
  {
    name: "malformed-payload",
    purpose: "A payload that is not valid JSON. It is reported, never coerced.",
    payload: "{not json",
    expectedRejection: "MALFORMED_MESSAGE"
  },
  {
    name: "absent-versus-null",
    purpose: "An explicitly null receiver, distinguishable from an absent one.",
    payload: JSON.stringify({ kind: "invoke", id: "extension-1:6", operation: "demo.echo", receiver: null, content: { text: "x" } })
  }
]

// Invalid frames are vectors too, so oversized lengths, unsupported versions and
// unsupported encodings are checked against stored bytes rather than against each
// implementation's own producer.
//
// Each declared length is computed rather than hand-written, because the length counts the
// version byte, the encoding identifier and the payload. An invalid frame must be complete,
// otherwise it would be reported as needing more bytes rather than rejected, which is a
// different condition.
// Build one complete invalid frame with an explicit tag pair.
const taggedFrame = (payload, version, encoding) => {
  const payloadBytes = Buffer.from(payload, "utf8")
  const regionLength = payloadBytes.length + 2
  const head = Buffer.alloc(headerBytes)
  head.writeUInt32BE(regionLength, 0)
  return Buffer.concat([head, Buffer.from([version, encoding]), payloadBytes]).toString("hex")
}

const invalidFrames = [
  {
    name: "unsupported-version",
    purpose: "A complete frame whose version byte is not the supported protocol version.",
    frame: taggedFrame("{\"kind\":\"hello\"}", 2, encodingJson),
    expectedFailure: "VERSION_UNSUPPORTED"
  },
  {
    name: "unsupported-encoding",
    purpose: "A complete frame whose encoding identifier is reserved rather than implemented.",
    frame: taggedFrame("{\"kind\":\"h\"}", protocolVersion, 2),
    expectedFailure: "ENCODING_UNSUPPORTED"
  },
  {
    name: "oversized-length",
    purpose: "A declared length beyond the configured maximum, refused before any allocation.",
    frame: Buffer.from([0xff, 0xff, 0xff, 0xff, protocolVersion, encodingJson]).toString("hex"),
    expectedFailure: "FRAME_TOO_LARGE"
  },
  {
    name: "length-cannot-hold-identifiers",
    purpose: "A declared length shorter than the version and encoding identifiers.",
    frame: Buffer.from([0, 0, 0, 1, protocolVersion]).toString("hex"),
    expectedFailure: "INVALID_LENGTH"
  }
]

const document = {
  protocol: "moriarty-universal-communication-protocol",
  version: protocolVersion,
  encoding: "utf8-json",
  headerLayout: {
    lengthFieldBytes: headerBytes,
    byteOrder: "network (most significant byte first)",
    lengthCounts: "the version byte, the encoding identifier byte and the payload",
    versionOffset: headerBytes,
    encodingOffset: headerBytes + 1,
    payloadOffset: headerBytes + 2,
    protocolVersion,
    encodingJson
  },
  // Every message vector carries the exact stored frame bytes, computed once here. Neither
  // implementation defines the layout by asserting its own output.
  cases: cases.map(({ name, purpose, payload, expectedRejection }) => ({
    name,
    purpose,
    payload,
    frame: frame(payload),
    ...(expectedRejection ? { expectedRejection } : {})
  })),
  invalidFrames
}

fs.mkdirSync(outputDirectory, { recursive: true })
fs.writeFileSync(outputPath, JSON.stringify(document, null, 2) + "\n", "utf8")

console.log(`wrote ${outputPath} with ${cases.length} message vectors and ${invalidFrames.length} invalid frames`)