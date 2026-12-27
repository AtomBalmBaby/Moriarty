/**
 * Message framing for the Moriarty universal communication protocol.
 *
 * This is the TypeScript counterpart of the native framing layer. It implements the
 * same frame layout, so the two implementations agree byte for byte, and the shared
 * golden vectors under engine/protocol/fixtures prove it rather than assume it.
 *
 * Chosen frame layout, stated explicitly:
 *
 *   bytes 0..3   region length, unsigned 32-bit, network byte order
 *   byte  4      protocol version
 *   byte  5      encoding identifier
 *   bytes 6..    encoded message payload
 *
 * The length field counts everything after it: the version byte, the encoding
 * identifier byte and the payload. So the whole frame is HEADER_BYTES + length bytes
 * and the payload is length - 2 bytes. The version and the encoding identifier each
 * occupy exactly one defined location per frame and are not duplicated in the payload.
 *
 * Framing integrity is explicit. A rejected frame does not resume framing at the next
 * byte: once rejected, framingLost() is true and no further frame is produced, because
 * continuing would mean silently discarding arbitrary bytes of a stream whose integrity
 * is gone. The connection settles instead.
 *
 * Memory is bounded: bytes are appended only while the declared length is within the
 * configured maximum, and a declared length beyond that bound is rejected before any
 * allocation happens. One receive need not contain exactly one message, so several
 * coalesced frames are handled one at a time and frames split across arbitrary reads are
 * reassembled.
 */

export const PROTOCOL_VERSION = 1

/** Encoding identifiers. 0 is never valid, 1 is UTF-8 JSON, 2..254 are reserved and
 *  reported as unsupported rather than guessed, 255 is never valid. */
export const ENCODING_NONE = 0
export const ENCODING_JSON = 1

export const HEADER_BYTES = 4

export const DEFAULT_MAXIMUM_FRAME_BYTES = 4 * 1024 * 1024
export const MINIMUM_MAXIMUM_FRAME_BYTES = 64
export const MAXIMUM_MAXIMUM_FRAME_BYTES = 64 * 1024 * 1024

/**
 * The largest integer a JavaScript number represents exactly. Values outside it are
 * refused rather than rounded, so a native 64-bit identifier never loses precision.
 * Protocol identifiers are therefore strings; only integers inside this range are
 * carried as numbers.
 */
export const EXACT_INTEGER_LIMIT = 9_007_199_254_740_955

export type ProtocolFailureCode =
  | "NONE"
  | "FRAME_TOO_LARGE"
  | "INVALID_LENGTH"
  | "VERSION_UNSUPPORTED"
  | "ENCODING_UNSUPPORTED"
  | "MALFORMED_MESSAGE"
  | "INVALID_MESSAGE"
  | "UNKNOWN_OPERATION"
  | "INVALID_ARGUMENT"
  | "DUPLICATE_CORRELATION"
  | "OUTSTANDING_LIMIT"
  | "CAPACITY_EXHAUSTED"
  | "INTEGER_PRECISION"
  | "CANCELLED"
  | "NOT_FOUND"
  | "PARTICIPANT_GONE"
  // An invocation refused before execution because no authorization handling
  // exists for it. Additive to the vocabulary: the wire carries the code as a
  // string, so an existing peer is unaffected.
  | "UNAUTHORIZED"
  | "INTERNAL"

export interface ProtocolFailure {
  code: ProtocolFailureCode
  message: string
  /** Whether retrying is meaningful at all. */
  retryable: boolean
  /** Whether the operation was actually executed. A refusal before execution is not
   *  evidence that nothing happened remotely, and a lost response is not evidence either. */
  executed: boolean
}

export const noFailure = (): ProtocolFailure => ({
  code: "NONE",
  message: "",
  retryable: false,
  executed: false
})

export interface Frame {
  version: number
  encoding: number
  /** The encoded payload, without the header and without the two tag bytes. */
  payload: string
}

export type FrameDecodeStatus = "complete" | "need-more" | "rejected"

export interface FrameDecodeOutcome {
  status: FrameDecodeStatus
  frame: Frame
  failure: ProtocolFailure
}

const emptyFrame = (): Frame => ({ version: 0, encoding: 0, payload: "" })

/** The whole frame size for a given region length. */
export const framedSize = (regionLength: number): number => HEADER_BYTES + regionLength

/**
 * Whether a declared region length is within the configured bound. This is checked
 * before any allocation is attempted from an untrusted value.
 */
export const lengthWithinBound = (regionLength: number, maximumFrameBytes: number): boolean => {
  if (regionLength > maximumFrameBytes) return false
  return framedSize(regionLength) <= maximumFrameBytes
}

export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)
  private readonly maximumFrameBytes: number
  private lost = false
  private decodedFrames = 0
  private rejectedFrames = 0

  public constructor(maximumFrameBytes: number = DEFAULT_MAXIMUM_FRAME_BYTES) {
    this.maximumFrameBytes = maximumFrameBytes
  }

  /** Append received bytes. Bounded by the configured maximum. */
  public feed(bytes: Buffer): void {
    if (bytes.length === 0) return

    // Once framing integrity is lost no further byte is appended.
    if (this.lost) return

    if (this.buffer.length + bytes.length > this.maximumFrameBytes) {
      // The untrusted length already exceeds the bound, so nothing is allocated beyond
      // it. The rejection is explicit and counted.
      this.lost = true
      this.rejectedFrames += 1
      return
    }

    this.buffer = Buffer.concat([this.buffer, bytes])
  }

  /** Decode the next complete frame, or report what is needed. */
  public takeFrame(): FrameDecodeOutcome {
    const failure = noFailure()

    if (this.lost) {
      failure.code = "INVALID_LENGTH"
      failure.message = "framing integrity was lost by an earlier rejected frame"
      return { status: "rejected", frame: emptyFrame(), failure }
    }

    if (this.buffer.length < HEADER_BYTES)
      return { status: "need-more", frame: emptyFrame(), failure }

    // The length field is unsigned 32-bit, network byte order.
    const regionLength = this.buffer.readUInt32BE(0)

    // The bound is checked before any allocation is attempted from the value.
    if (!lengthWithinBound(regionLength, this.maximumFrameBytes)) {
      this.lost = true
      this.rejectedFrames += 1

      failure.code = "FRAME_TOO_LARGE"
      failure.message = `declared frame region length ${regionLength} exceeds the configured maximum of ${this.maximumFrameBytes}`

      return { status: "rejected", frame: emptyFrame(), failure }
    }

    // The region holds the version byte, the encoding byte and the payload, so it must
    // be at least two bytes.
    if (regionLength < 2) {
      this.lost = true
      this.rejectedFrames += 1

      failure.code = "INVALID_LENGTH"
      failure.message = `declared frame region length ${regionLength} cannot hold the version and encoding identifiers`

      return { status: "rejected", frame: emptyFrame(), failure }
    }

    if (this.buffer.length < framedSize(regionLength))
      return { status: "need-more", frame: emptyFrame(), failure }

    const version = this.buffer.readUInt8(HEADER_BYTES)
    const encoding = this.buffer.readUInt8(HEADER_BYTES + 1)

    // Version and encoding are validated at their single defined location. Neither is
    // negotiated and neither is duplicated inside the payload.
    if (version !== PROTOCOL_VERSION) {
      this.lost = true
      this.rejectedFrames += 1

      failure.code = "VERSION_UNSUPPORTED"
      failure.message = `protocol version ${version} is not supported; only version ${PROTOCOL_VERSION} is`

      return { status: "rejected", frame: emptyFrame(), failure }
    }

    if (encoding !== ENCODING_JSON) {
      this.lost = true
      this.rejectedFrames += 1

      failure.code = "ENCODING_UNSUPPORTED"
      failure.message = `message encoding ${encoding} is not supported`

      return { status: "rejected", frame: emptyFrame(), failure }
    }

    const payload = this.buffer.subarray(HEADER_BYTES + 2, framedSize(regionLength)).toString("utf8")

    // Consume exactly this frame and nothing else, so remaining bytes stay buffered and
    // several coalesced frames are handled one at a time.
    this.buffer = this.buffer.subarray(framedSize(regionLength))

    this.decodedFrames += 1

    return {
      status: "complete",
      frame: { version, encoding, payload },
      failure: noFailure()
    }
  }

  public framingLost(): boolean {
    return this.lost
  }

  public bufferedBytes(): number {
    return this.buffer.length
  }

  public decodedCount(): number {
    return this.decodedFrames
  }

  public rejectedCount(): number {
    return this.rejectedFrames
  }
}

export class FrameEncoder {
  private readonly maximumFrameBytes: number

  public constructor(maximumFrameBytes: number = DEFAULT_MAXIMUM_FRAME_BYTES) {
    this.maximumFrameBytes = maximumFrameBytes
  }

  /**
   * Encode one payload as one complete frame. An oversized payload is refused
   * explicitly rather than emitted.
   */
  public encode(payload: string): { frame: Buffer | null; failure: ProtocolFailure } {
    const failure = noFailure()
    const payloadBytes = Buffer.from(payload, "utf8")

    // The region holds the version byte, the encoding byte and the payload.
    const regionLength = payloadBytes.length + 2

    if (!lengthWithinBound(regionLength, this.maximumFrameBytes)) {
      failure.code = "FRAME_TOO_LARGE"
      failure.message = `payload of ${payloadBytes.length} bytes exceeds the configured maximum frame of ${this.maximumFrameBytes}`

      return { frame: null, failure }
    }

    const frame = Buffer.alloc(framedSize(regionLength))

    // Network byte order, most significant byte first.
    frame.writeUInt32BE(regionLength, 0)
    frame.writeUInt8(PROTOCOL_VERSION, HEADER_BYTES)
    frame.writeUInt8(ENCODING_JSON, HEADER_BYTES + 1)
    payloadBytes.copy(frame, HEADER_BYTES + 2)

    return { frame, failure: noFailure() }
  }

  public maximumFrameSize(): number {
    return this.maximumFrameBytes
  }
}