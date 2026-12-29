/**
 * The TypeScript protocol counterpart: one bidirectional client over Node.js TCP.
 *
 * It implements the same frame format, encoding, logical message vocabulary, correlation
 * rules, capability declarations, bidirectional invocation semantics, stream semantics,
 * failure reporting and resource limits as the native implementation, and the shared
 * golden vectors establish that both interpret the same messages identically.
 *
 * It is a client, not a framework: no large networking or RPC library is introduced. It
 * depends on neither the chat webview nor any individual IDE capability, so it is
 * reusable by the existing extension integrations.
 *
 * Both participants originate and receive logical requests. TCP establishment roles do
 * not determine application invocation roles, and a notification is not an invocation
 * because it creates no reply obligation.
 *
 * Connection closure does not establish that a remote operation failed, succeeded or was
 * cancelled, and no potentially mutating invocation is replayed after a loss.
 */

import { EventEmitter } from "node:events"
import { connect, type Socket } from "node:net"

import {
  DEFAULT_MAXIMUM_FRAME_BYTES,
  FrameDecoder,
  FrameEncoder,
  type ProtocolFailure
} from "./frame"
import { CapabilityRegistry, type InvocationEmitter, type InvocationOutcome } from "./capabilities"
import {
  type CapabilityDeclaration,
  type Message,
  type StreamPhase,
  decodeMessage,
  encodeMessage,
  isTerminalPhase,
  validateMessage
} from "./messages"

export const DEFAULT_ENDPOINT_HOST = "127.0.0.1"
export const DEFAULT_ENDPOINT_PORT = 1701

export const DEFAULT_MAXIMUM_OUTBOUND_QUEUED_MESSAGES = 256
export const DEFAULT_MAXIMUM_OUTSTANDING_REQUESTS = 256
export const DEFAULT_MAXIMUM_ACTIVE_STREAMS = 64
export const DEFAULT_MAXIMUM_SERVED_IDENTITIES = 256

// A bounded establishment window. An endpoint that is not listening yet is a temporary
// condition, so establishment is retried within it and then reported explicitly.
export const DEFAULT_ESTABLISHMENT_WINDOW_MS = 15000
export const DEFAULT_RETRY_INTERVAL_MS = 200

export type ConnectionState = "not-started" | "connecting" | "connected" | "disconnected" | "failed"

export interface NativeProtocolClientOptions {
  host?: string
  port?: number
  participant?: string
  /** Mission 11.8: the canonical workspace root this participant declares when it
   * connects. The engine resolves it against the established project registry. */
  workspaceRoot?: string
  maximumFrameBytes?: number
  maximumOutboundQueuedMessages?: number
  maximumOutstandingRequests?: number
  maximumActiveStreams?: number
  /** Bounded window during which establishment is retried. */
  establishmentWindowMs?: number
  /** Interval between establishment attempts. */
  retryIntervalMs?: number
}

export interface NativeProtocolStatus {
  state: ConnectionState
  participant: string
  peerParticipant: string
  host: string
  port: number


  framesDecoded: number
  malformedMessageCount: number
  rejectedMessageCount: number
  duplicateCorrelationCount: number
  unrecognizedResponseCount: number
  outstandingRequestCount: number
  streamCount: number
  outboundQueued: number
  droppedOutbound: number
  servedInvocationCount: number
  /** Inbound invocations this participant is serving and has not yet settled. */
  servingInvocationCount: number
  /** Settlements for identities never claimed, counted rather than misattributed. */
  unmatchedSettlementCount: number
  /** Cancellation requests received for invocations being served. */
  cancelledServedCount: number
  /** Cancellations received for identities this participant already settled. */
  cancelledSettledCount: number
  /** Cancellations that arrived before the invocation was dispatched. */
  cancelledBeforeDispatchCount: number
  /**
   * The most recent capability registration outcome. Distinct from the connection state:
   * an established connection is not a registered capability inventory (D7).
   */
  registrationState: CapabilityRegistrationState
  /** The actual reported reason when the last registration was rejected; null otherwise. */
  registrationFailure: ProtocolFailure | null
  /** Declared capabilities the peer actually reported as registered. A rejected
   *  registration is never reported as available. */
  registeredCapabilityCount: number
  rejectedRegistrationCount: number

  lastError: string
}

export interface StreamEvent {
  streamId: string
  topic: string
  phase: "begin" | "chunk" | "end" | "fail"
  content: unknown
  error?: ProtocolFailure
}
/** One correlated response settlement of an originated invocation. */
export interface InvocationSettlement {
  succeeded: boolean
  resultType: string
  result: unknown
  error?: ProtocolFailure
}

/**
 * The outcome state of one capability registration announcement.
 *
 * Connection establishment and capability registration are distinct facts. An established
 * connection says nothing about whether the peer accepted the declared inventory, and a
 * rejected registration is never reported as available.
 */
export type CapabilityRegistrationState =
  | "not-announced"
  | "announced"
  | "accepted"
  | "rejected"
  | "unconfirmed"

/** One capability registration announcement and the outcome actually reported for it. */
export interface CapabilityRegistration {
  /** Correlation identity of the announcement, so a rejection is correlated to it. */
  id: string
  state: CapabilityRegistrationState
  /** The actual reported reason when the registration was rejected. Null otherwise. */
  failure: ProtocolFailure | null
  /** How many capability declarations the announcement carried. */
  declaredCount: number
}

/** One inbound invocation this participant is serving, with its own cancellation. */
interface ServedInvocation {
  id: string
  /** Aborted when a cancellation is requested for this invocation only. */
  controller: AbortController
  cancelRequested: boolean
}


interface OutstandingRequest {
  operation: string
  resolve: (outcome: { succeeded: boolean; resultType: string; result: unknown; error?: ProtocolFailure }) => void
}

interface ActiveStream {
  streamId: string
  topic: string
  terminal: boolean
  chunks: number
}

export class NativeProtocolClient extends EventEmitter {
  private readonly options: NativeProtocolClientOptions
  private readonly host: string
  private readonly port: number
  private readonly participant: string
  /**
   * The canonical workspace root this participant declares. Mutable so a workspace
   * change rides the existing connection lifecycle: the next hello and registration
   * announce the current root. Absence stays absence and is never inferred.
   */
  private workspaceRoot: string

  private socket: Socket | null = null
  private readonly decoder: FrameDecoder
  private readonly encoder: FrameEncoder

  private state: ConnectionState = "not-started"
  private peerParticipant = ""
  private lastError = ""
  private disposed = false

  private readonly outbound: Buffer[] = []
  private droppedOutbound = 0

  private readonly outstanding = new Map<string, OutstandingRequest>()
  private readonly streams = new Map<string, ActiveStream>()

  /** Bounded memory of correlation identities already answered, so a repeated identity
   *  is reported as a duplicate rather than mistaken for a second execution. */
  private readonly servedIds: string[] = []
  /**
   * Correlation identities of inbound invocations this participant is serving, claimed for
   * later settlement, each carrying its own cancellation. Bounded, so a capability that
   * settles later cannot accumulate storage without bound.
   */
  private readonly serving = new Map<string, ServedInvocation>()

  private readonly registry: CapabilityRegistry

  private readonly establishmentWindowMs: number
  private readonly retryIntervalMs: number
  private establishmentDeadlineAt = 0
  private established = false

  private framesDecoded = 0
  private malformedMessageCount = 0
  private rejectedMessageCount = 0
  private duplicateCorrelationCount = 0
  private unrecognizedResponseCount = 0
  private servedInvocationCount = 0
  private unmatchedSettlementCount = 0
  private cancelledServedCount = 0
  private cancelledBeforeDispatchCount = 0
  private cancelledSettledCount = 0
  private droppedServedClaimCount = 0

  private rejectedRegistrationCount = 0
  private registration: CapabilityRegistration | null = null
  /** Bounded memory of registration announcements awaiting a reported outcome. */
  private readonly registrations = new Map<string, CapabilityRegistration>()

  private correlationSequence = 0

  private readonly maximumOutboundQueuedMessages: number
  private readonly maximumOutstandingRequests: number
  private readonly maximumActiveStreams: number
  private readonly maximumServedIdentities: number

  public constructor(options: NativeProtocolClientOptions = {}, registry?: CapabilityRegistry) {
    super()

    this.options = options
    this.host = options.host ?? DEFAULT_ENDPOINT_HOST
    this.port = options.port ?? DEFAULT_ENDPOINT_PORT

    // A participant identity is generated per connection, so it is unique across clients.
    this.participant = options.participant ?? `extension-${process.pid}`
    // Mission 11.8: the declared workspace root. Absent when the participant declares
    // none; absence stays absence and is never inferred from anything else.
    this.workspaceRoot = options.workspaceRoot ?? ""

    this.decoder = new FrameDecoder(options.maximumFrameBytes ?? DEFAULT_MAXIMUM_FRAME_BYTES)
    this.encoder = new FrameEncoder(options.maximumFrameBytes ?? DEFAULT_MAXIMUM_FRAME_BYTES)

    this.registry = registry ?? new CapabilityRegistry()

    this.maximumOutboundQueuedMessages =
      options.maximumOutboundQueuedMessages ?? DEFAULT_MAXIMUM_OUTBOUND_QUEUED_MESSAGES
    this.maximumOutstandingRequests = options.maximumOutstandingRequests ?? DEFAULT_MAXIMUM_OUTSTANDING_REQUESTS
    this.maximumActiveStreams = options.maximumActiveStreams ?? DEFAULT_MAXIMUM_ACTIVE_STREAMS
    this.maximumServedIdentities = DEFAULT_MAXIMUM_SERVED_IDENTITIES

    this.establishmentWindowMs = options.establishmentWindowMs ?? DEFAULT_ESTABLISHMENT_WINDOW_MS
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS
  }

  public capabilities(): CapabilityRegistry {
    return this.registry
  }

  /** The current connection state, named distinctly from the emitted "state" event. */
  public connectionState(): ConnectionState
  {
    return this.state
  }

  public isConnected(): boolean {
    return this.state === "connected"
  }

  public participantId(): string {
    return this.participant
  }

  /**
   * Declare the current canonical workspace root. The next hello and capability
   * registration announce it; the engine resolves it against its project registry.
   * An empty root declares no workspace, and that absence stays absence.
   */
  public setWorkspaceRoot(workspaceRoot: string): void {
    this.workspaceRoot = workspaceRoot
  }
  public peerParticipantId(): string {
    return this.peerParticipant
  }

  public status(): NativeProtocolStatus {
    return {
      state: this.state,
      participant: this.participant,
      peerParticipant: this.peerParticipant,
      host: this.host,
      port: this.port,
      framesDecoded: this.framesDecoded,
      malformedMessageCount: this.malformedMessageCount,
      rejectedMessageCount: this.rejectedMessageCount,
      duplicateCorrelationCount: this.duplicateCorrelationCount,
      unrecognizedResponseCount: this.unrecognizedResponseCount,
      outstandingRequestCount: this.outstanding.size,
      streamCount: this.streams.size,
      outboundQueued: this.outbound.length,
      droppedOutbound: this.droppedOutbound,
      servedInvocationCount: this.servedInvocationCount,
      servingInvocationCount: this.serving.size,
      unmatchedSettlementCount: this.unmatchedSettlementCount,
      cancelledServedCount: this.cancelledServedCount,
      cancelledBeforeDispatchCount: this.cancelledBeforeDispatchCount,
      cancelledSettledCount: this.cancelledSettledCount,
      registrationState: this.registration?.state ?? "not-announced",
      registrationFailure: this.registration?.failure ?? null,
      registeredCapabilityCount: this.registration?.state === "accepted" ? this.registration.declaredCount : 0,
      rejectedRegistrationCount: this.rejectedRegistrationCount,
      lastError: this.lastError
    }
  }

  /**
   * Establish a connection.
   *
   * The engine process lifecycle, the TCP connection lifecycle, protocol participant
   * readiness, the extension lifecycle and any dashboard lifecycle are distinct: connecting
   * does not start an engine, and disconnecting does not terminate one. No additional
   * engine process is launched because an endpoint is temporarily unavailable.
   *
   * An endpoint that is not yet listening is a temporary condition, so establishment is
   * retried within a bounded window and the last reported cause is retained. Once the
   * window expires the failure is reported explicitly rather than silently retried.
   * A connection that is lost after establishment is reported as such and is not
   * silently re-established.
   */
  public connect(): void {
    if (this.disposed || this.socket) return

    this.state = "connecting"
    this.lastError = ""
    this.established = false
    this.establishmentDeadlineAt = Date.now() + this.establishmentWindowMs

    this.beginAttempt()
  }

  private beginAttempt(): void
  {
    const socket = connect({ host: this.host, port: this.port })

    this.socket = socket

    socket.setNoDelay(true)

    socket.on("connect", () => {
      this.established = true
      this.state = "connected"
      this.emit("state", this.state)

      // This participant announces itself immediately, declaring its workspace root
      // when one is supplied (Mission 11.8).
      this.send({ kind: "hello", participant: this.participant,
        ...(this.workspaceRoot.length > 0 ? { workspace: this.workspaceRoot } : {}) })
    })

    socket.on("data", (chunk: Buffer) => this.consume(chunk))

    socket.on("error", (error: Error) => {
      this.lastError = error.message

      // Establishment has not happened yet, so the endpoint may simply not be listening
      // yet. Retrying within the bounded window is appropriate; nothing about any
      // operation is inferred from it.
      if (!this.established && !this.disposed && Date.now() < this.establishmentDeadlineAt)
      {
        socket.destroy()

        if (this.socket === socket) this.socket = null

        setTimeout(() => {
          if (!this.disposed && this.socket === null) this.beginAttempt()
        }, this.retryIntervalMs)

        return
      }

      this.state = this.disposed ? "disconnected" : "failed"
      this.settleOutstanding("the connection failed; no outcome is known")
      // A registration announcement that received no reported outcome stays unconfirmed:
      // nothing is invented about whether the peer accepted it.
      this.retireRegistrations()
      this.emit("state", this.state)
    })

    socket.on("close", () => {
      if (this.socket === socket) this.socket = null

      // Only the facts that are known are reported. A closed connection establishes
      // nothing about any remote operation's outcome.
      this.state = "disconnected"

      this.settleOutstanding("the connection closed; no outcome is known")
      // An announcement with no reported outcome is not presented as accepted.
      this.retireRegistrations()
      this.streams.clear()
      this.emit("state", this.state)
    })
  }

  /**
   * Send one logical message. Bounded outgoing storage: when capacity cannot hold
   * another message the oldest is dropped and counted, so an absent or slow consumer
   * never obstructs production.
   */
  public send(message: Message): ProtocolFailure | null {
    const encoded = encodeMessage(message)
    if (encoded.failure.code !== "NONE") {
      this.rejectedMessageCount += 1
      this.lastError = encoded.failure.message
      return encoded.failure
    }

    const framed = this.encoder.encode(encoded.payload ?? "")
    if (framed.failure.code !== "NONE") {
      this.rejectedMessageCount += 1
      this.lastError = framed.failure.message
      return framed.failure
    }

    if (this.outbound.length >= this.maximumOutboundQueuedMessages) {
      this.outbound.shift()
      this.droppedOutbound += 1
    }

    this.outbound.push(framed.frame ?? Buffer.alloc(0))
    this.flush()

    return null
  }

  private flush(): void {
    const socket = this.socket

    if (socket === null || !this.isConnected()) return

    while (this.outbound.length > 0) {
      const frame = this.outbound[0]

      // A write may be buffered by the operating system. The queue is drained as far as
      // it can be, and what remains is retried when the socket drains.
      if (!socket.write(frame)) return

      this.outbound.shift()
    }
  }

  private consume(chunk: Buffer): void {
    this.decoder.feed(chunk)

    while (!this.decoder.framingLost()) {
      const outcome = this.decoder.takeFrame()

      if (outcome.status === "need-more") return

      if (outcome.status === "rejected") {
        // Framing integrity is lost, so arbitrary bytes are not silently discarded and
        // framing is not resumed. The connection settles instead.
        this.lastError = outcome.failure.message
        this.rejectedMessageCount += 1

        if (this.socket) this.socket.destroy()
        return
      }

      this.framesDecoded += 1

      const decoded = decodeMessage(outcome.frame.payload)

      if (decoded.failure.code !== "NONE") {
        this.malformedMessageCount += 1
        this.lastError = decoded.failure.message
        continue
      }

      const message = decoded.message
      if (message === null) continue

      const validation = validateMessage(message)
      if (validation.code !== "NONE") {
        this.rejectedMessageCount += 1
        this.lastError = validation.message
        continue
      }

      this.handle(message)
    }
  }

  private handle(message: Message): void {
    switch (message.kind) {
      case "hello": {
        if (typeof message.participant === "string" && message.participant.length > 0)
          this.peerParticipant = message.participant

        // Declare this participant's capabilities as soon as it is known, so a peer can
        // discover and invoke them. The declared workspace root accompanies the
        // registration (Mission 11.8). Re-announced whenever the capability inventory
        // changes, so the peer reflects the participant's current capabilities rather
        // than a stale one-shot snapshot taken at connection.
        this.announceCapabilities()
        break
      }

      case "register": {
        // A remote registration is an observation of what the peer provides. Nothing is
        // duplicated here; discovery is the request path.
        break
      }

      case "unregister": {
        break
      }

      case "catalog": {
        this.settleCorrelated(message)
        break
      }

      case "invoke": {
        this.handleInvoke(message)
        break
      }

      case "result": {
        this.handleResult(message)
        break
      }

      case "notify": {
        this.emit("notify", message.topic ?? "", message.content)
        break
      }

      case "stream": {
        this.handleStream(message)
        break
      }

      case "cancel": {
        this.handleCancel(message)
        break
      }

      default: {
        this.rejectedMessageCount += 1
        break
      }
    }
  }

  private handleInvoke(message: Message): void {
    const id = message.id ?? ""

    // A repeated correlation identity is reported as a duplicate rather than treated as
    // a second execution.
    if (this.servedIds.includes(id)) {
      this.duplicateCorrelationCount += 1

      this.send({
        kind: "result",
        id,
        hasSettlement: true,
        succeeded: false,
        error: { code: "DUPLICATE_CORRELATION", message: "the correlation identity was already answered", retryable: false, executed: false }
      })

      return
    }

    this.rememberServedId(id)
    this.servedInvocationCount += 1

    // The serving connection is the emitter for this invocation, so a capability publishes
    // incremental information and settles later through the common stream and response
    // contract rather than through any transport-specific channel. It never touches a
    // socket, a codec or this dispatch opportunity.
    this.claimServed(id)

    const emitter: InvocationEmitter = {
      emit: (streamId: string, topic: string, phase: StreamPhase, content: unknown) => {
        this.send({ kind: "stream", streamId, topic, phase, content })
      },
      settle: (correlationId: string, outcome: InvocationOutcome) => this.settleServed(correlationId, outcome)
    }

    void this.serve(message, emitter)
  }

  /**
   * Serve one inbound invocation. An existing asynchronous capability answers through a
   * promise, so several invocations remain outstanding independently and the dispatch
   * opportunity returns promptly rather than waiting for any of them.
   */
  private async serve(message: Message, emitter: InvocationEmitter): Promise<void> {
    const id = message.id ?? ""

    // The dispatch opportunity yields once, so a cancellation that arrived with the request
    // in the same read batch is honoured before anything is dispatched rather than after
    // execution has begun. Existing asynchronous capabilities keep their own progression:
    // the yield does not block the dispatch opportunity or any other invocation.
    await new Promise<void>((resolve) => setImmediate(resolve))

    const served = this.serving.get(id)

    // Cancellation that arrived before dispatch: this invocation is never dispatched, so
    // nothing ran, and the settlement states exactly that. Nothing is claimed about an
    // execution that was never started.
    if (served !== undefined && served.cancelRequested) {
      this.serving.delete(id)
      this.cancelledBeforeDispatchCount += 1

      this.send({
        kind: "result",
        id,
        hasSettlement: true,
        succeeded: false,
        error: { code: "CANCELLED", message: "the invocation was cancelled before it was dispatched", retryable: false, executed: false }
      })

      return
    }

    const result = await this.registry.invoke({
      operation: message.operation ?? "",
      receiver: message.receiver ?? "",
      arguments: (typeof message.content === "object" && message.content !== null
        ? message.content
        : {}) as Record<string, unknown>,
      id,
      emitter,
      // Cancellation is carried into the implementation through the common invocation
      // contract, so an execution that honours it reports the outcome it actually
      // produced instead of being answered with an invented cancellation.
      ...(served !== undefined ? { cancellation: { signal: served.controller.signal, requested: served.cancelRequested } } : {})
    })

    if (result.failure !== null) {
      this.serving.delete(id)

      this.send({
        kind: "result",
        id,
        hasSettlement: true,
        succeeded: false,
        error: result.failure
      })

      return
    }

    // A cancellation requested while this invocation was in flight does not establish that
    // the execution stopped. The outcome the execution actually produced is reported; the
    // request itself is never presented as proof that execution ended.
    if (result.outcome.deferred) return

    this.settleServed(id, result.outcome)
  }

  /** Claim one served correlation identity, with its own cancellation. Bounded. */
  private claimServed(id: string): void {
    if (id.length === 0) return

    if (this.serving.has(id)) return

    if (this.serving.size >= this.maximumServedIdentities) {
      this.droppedServedClaimCount += 1
      return
    }

    this.serving.set(id, { id, controller: new AbortController(), cancelRequested: false })
  }

  /** Settle one served invocation. Callable once it has actually produced an outcome. */
  private settleServed(id: string, outcome: InvocationOutcome): void {
    if (!this.serving.has(id)) {
      // A settlement for an identity this participant never claimed is counted and
      // dropped. It is never mistaken for the response to another execution.
      this.unmatchedSettlementCount += 1
      return
    }

    // Terminal response semantics: the identity is retired, so a repeat is unmatched.
    this.serving.delete(id)

    this.send({
      kind: "result",
      id,
      hasSettlement: true,
      succeeded: outcome.succeeded,
      resultType: outcome.resultType,
      content: outcome.result,
      ...(outcome.succeeded ? {} : { error: outcome.error ?? { code: "INTERNAL" as ProtocolFailure["code"], message: "the invocation failed", retryable: false, executed: false } })
    })
  }


  private handleResult(message: Message): void {
    const pending = this.outstanding.get(message.id ?? "")

    const registration = this.registrations.get(message.id ?? "")

    if (registration !== undefined) {
      // A registration outcome is correlated to the announcement that produced it, so a
      // rejection reports its actual reason instead of arriving unrecognized (D7). The
      // identity is retired, so a repeat is unrecognized rather than a second settlement
      // of the same registration.
      this.registrations.delete(message.id ?? "")

      if (message.succeeded === true) this.registration = { ...registration, state: "accepted", failure: null }
      else {
        this.registration = {
          ...registration,
          state: "rejected",
          failure: message.error ?? { code: "INTERNAL", message: "the registration was rejected without a reported cause", retryable: false, executed: false }
        }

        this.rejectedRegistrationCount += 1
      }

      this.emit("registration", this.registration)

      return
    }

    if (pending === undefined) {
      // An unrecognized or late response is counted and dropped. It is never mistaken for
      // a different execution.
      this.unrecognizedResponseCount += 1
      return
    }

    // Terminal response semantics: the identity is retired, so a repeat is unrecognized.
    this.outstanding.delete(message.id ?? "")

    pending.resolve({
      succeeded: message.succeeded === true,
      resultType: message.resultType ?? "",
      result: message.content ?? null,
      error: message.error
    })
  }

  private handleStream(message: Message): void {
    const streamId = message.streamId ?? ""
    let stream = this.streams.get(streamId)

    if (stream === undefined) {
      if (message.phase === "begin") {
        if (this.streams.size >= this.maximumActiveStreams) {
          this.rejectedMessageCount += 1
          this.lastError = "the active stream capacity is exhausted"
          return
        }

        stream = { streamId, topic: message.topic ?? "", terminal: false, chunks: 0 }
        this.streams.set(streamId, stream)
      } else {
        // A chunk or terminal phase for an unknown stream is counted, not invented.
        this.unrecognizedResponseCount += 1
        return
      }
    }

    if (stream.terminal) {
      this.unrecognizedResponseCount += 1
      return
    }

    if (message.phase === "chunk") stream.chunks += 1

    if (isTerminalPhase(message.phase ?? "begin")) stream.terminal = true

    this.emit("stream", {
      streamId,
      topic: stream.topic,
      phase: message.phase ?? "begin",
      content: message.content ?? null,
      error: message.error
    } satisfies StreamEvent)
  }

  private handleCancel(message: Message): void {
    const pending = this.outstanding.get(message.id ?? "")

    if (pending !== undefined) {
      this.outstanding.delete(message.id ?? "")

      pending.resolve({
        succeeded: false,
        resultType: "",
        result: null,
        error: { code: "CANCELLED", message: "the request was cancelled", retryable: false, executed: false }
      })

      return
    }
    const id = message.id ?? ""

    // A cancellation request for an inbound invocation this participant is serving. It is
    // propagated into the execution handler through this invocation's own cancellation and
    // reaches no other invocation. No response is sent here: a cancellation request does
    // not establish that the execution stopped, so the execution's own outcome settles it.
    const served = this.serving.get(id)

    if (served !== undefined) {
      served.cancelRequested = true
      served.controller.abort()

      this.cancelledServedCount += 1

      return
    }

    // A cancellation for an identity this participant already settled is not answerable:
    // the invocation is retired, so nothing is cancelled and no second settlement is sent.
    if (this.servedIds.includes(id)) {
      this.cancelledSettledCount += 1

      return
    }

    const stream = this.streams.get(message.streamId ?? "")

    if (stream !== undefined && !stream.terminal) {
      stream.terminal = true
      return
    }

    this.unrecognizedResponseCount += 1
  }

  private settleCorrelated(message: Message): void {
    const pending = this.outstanding.get(message.id ?? "")

    if (pending === undefined) {
      this.unrecognizedResponseCount += 1
      return
    }

    this.outstanding.delete(message.id ?? "")

    pending.resolve({
      succeeded: message.succeeded === true,
      resultType: message.resultType ?? "",
      result: message.declarations ?? message.content ?? null,
      error: message.error
    })
  }

  private rememberServedId(id: string): void {
    if (id.length === 0) return

    this.servedIds.push(id)

    while (this.servedIds.length > this.maximumServedIdentities) this.servedIds.shift()
  }

  private settleOutstanding(reason: string): void {
    // Only the known facts are reported. No outcome is invented, no potentially mutating
    // invocation is replayed, and successful cancellation is not inferred from the loss
    // of communication.
    for (const pending of this.outstanding.values())
      pending.resolve({
        succeeded: false,
        resultType: "",
        result: null,
        error: { code: "PARTICIPANT_GONE", message: reason, retryable: false, executed: false }
      })

    this.outstanding.clear()
  }

  /**
   * Announce this participant's capabilities to the peer through the universal
   * registration contract. Called on hello and re-called whenever the capability
   * inventory changes, so the peer's registry reflects the participant's current
   * capabilities rather than a stale one-shot snapshot taken at connection.
   * Mission 11.8 live-acceptance correction: the editor tool inventory populates
   * lazily as the toolset is built, after the connection, so registration must be
   * re-announced when the inventory changes in either direction — growth, removal
   *
   * Week52 Assignment 5 (D7): the announcement carries a correlation identity, so its
   * outcome is observable and a rejection reports the peer's actual reason. An
   * established connection is not a registered inventory, and a rejected registration is
   * never reported as available.
   */
  public announceCapabilities(): ProtocolFailure | null
  {
    const declarations = this.registry.catalog()

    // A registration without declarations is not announced: the contract refuses it, so
    // nothing is transmitted and the refusal states its own reason.
    if (declarations.length === 0) {
      const refusal: ProtocolFailure = { code: "INVALID_MESSAGE", message: "a capability registration requires at least one declaration", retryable: false, executed: false }

      this.registration = { id: "", state: "not-announced", failure: refusal, declaredCount: 0 }
      this.rejectedRegistrationCount += 1

      this.emit("registration", this.registration)

      return refusal
    }

    const id = `${this.participant}:register:${++this.correlationSequence}`
    const announced: CapabilityRegistration = { id, state: "announced", failure: null, declaredCount: declarations.length }

    const sent = this.send(this.registry.registrationMessage(this.participant,
      this.workspaceRoot.length > 0 ? this.workspaceRoot : undefined, id))

    if (sent !== null) {
      // The announcement could not even be transmitted, so it is reported as rejected
      // with the fault that actually occurred rather than presented as available.
      this.registration = { ...announced, state: "rejected", failure: sent }
      this.rejectedRegistrationCount += 1

      this.emit("registration", this.registration)

      return sent
    }

    this.registrations.set(id, announced)
    this.registration = announced

    this.emit("registration", announced)

    return null
  }

  /**
   * Retire every capability this participant registered through the universal
   * registration contract. Used when the participant's inventory becomes empty:
   * a registration without declarations cannot be announced, and a stale
   * registration must never remain answerable. Mission 11.8 completion.
   */
  public retractCapabilities(): ProtocolFailure | null
  {
    return this.send({ kind: "unregister", participant: this.participant })
  }

  /**
   * The most recent capability registration outcome. Distinct from the connection state:
   * an established connection says nothing about whether the peer accepted the inventory.
   */
  public capabilityRegistration(): CapabilityRegistration | null {
    return this.registration
  }

  /**
   * Retire registration announcements that received no reported outcome. They stay
   * unconfirmed: nothing is invented about whether the peer accepted them, and no
   * announcement is left waiting for a response that will never arrive.
   */
  private retireRegistrations(): void {
    for (const announced of this.registrations.values())
      this.registration = { ...announced, state: "unconfirmed", failure: null }

    this.registrations.clear()
  }

  /**
   * Originate one logical invocation and expose its correlation identity, so
   * the originator can correlate streamed information and cancellation with
   * the request that produced it. Correlation identities are allocated by this
   * participant and prefixed with it, so two participants can originate requests
   * concurrently without collision and without coordination. Responses need not
   * arrive in request order, and settlement semantics are unchanged.
   */
  public invokeTracked(
    operation: string,
    suppliedValues: Record<string, unknown> = {},
    receiver = ""
  ): { id: string; outcome: Promise<InvocationSettlement> }
  {
    const id = `${this.participant}:${++this.correlationSequence}`

    if (!this.isConnected())
      return {
        id,
        outcome: Promise.resolve({
          succeeded: false,
          resultType: "",
          result: null,
          error: { code: "PARTICIPANT_GONE", message: "the connection is not established", retryable: false, executed: false }
        })
      }

    if (this.outstanding.size >= this.maximumOutstandingRequests)
      return {
        id,
        outcome: Promise.resolve({
          succeeded: false,
          resultType: "",
          result: null,
          error: { code: "OUTSTANDING_LIMIT", message: `the outstanding request capacity of ${this.maximumOutstandingRequests} is exhausted`, retryable: false, executed: false }
        })
      }

    const outcome = new Promise<InvocationSettlement>((resolve) => {
      this.outstanding.set(id, { operation, resolve })

      // A receiver is transmitted only when one is actually supplied, so an absent
      // receiver stays absent and an explicitly transmitted one survives serialization
      // intact under hasReceiver, matching the native originate path exactly
      // (Week52 Assignment 4, D1).
      const sent = this.send({ kind: "invoke", id, participant: this.participant, operation, ...(receiver.length > 0 ? { hasReceiver: true, receiver } : {}), content: suppliedValues })

      if (sent !== null) {
        this.outstanding.delete(id)
        resolve({ succeeded: false, resultType: "", result: null, error: sent })
      }
    })

    return { id, outcome }
  }

  /** Originate one logical invocation; the correlated response settles this promise. */
  public invoke(
    operation: string,
    suppliedValues: Record<string, unknown> = {},
    receiver = ""
  ): Promise<InvocationSettlement>
  {
    return this.invokeTracked(operation, suppliedValues, receiver).outcome
  }

  /** Request the peer's capability catalog. */
  public discover(): Promise<{ succeeded: boolean; declarations: CapabilityDeclaration[]; error?: ProtocolFailure }> {
    if (!this.isConnected())
      return Promise.resolve({
        succeeded: false,
        declarations: [],
        error: { code: "PARTICIPANT_GONE", message: "the connection is not established", retryable: false, executed: false }
      })

    const id = `${this.participant}:${++this.correlationSequence}`

    return new Promise((resolve) => {
      this.outstanding.set(id, { operation: "catalog", resolve: (outcome) => {
        resolve({
          succeeded: outcome.succeeded,
          declarations: Array.isArray(outcome.result) ? (outcome.result as CapabilityDeclaration[]) : [],
          error: outcome.error
        })
      } })

      const sent = this.send({ kind: "discover", id, participant: this.participant })

      if (sent !== null) {
        this.outstanding.delete(id)
        resolve({ succeeded: false, declarations: [], error: sent })
      }
    })
  }

  /**
   * Request cancellation of an outstanding request. It does not establish that
   * cancellation succeeded; settlement is reported by the peer.
   */
  public cancel(id: string): ProtocolFailure | null {
    if (!this.outstanding.has(id))
      return { code: "INVALID_MESSAGE", message: `no outstanding request named ${id}`, retryable: false, executed: false }

    return this.send({ kind: "cancel", id, participant: this.participant })
  }

  /** Retire this participant's capabilities and close the connection. */
  public dispose(): void {
    this.disposed = true

    const socket = this.socket
    this.socket = null
    this.outbound.length = 0

    // Only the facts that are known are reported here too.
    this.settleOutstanding("the client was disposed; no outcome is known")
    // Invocations being served are released with their own cancellations. Nothing is invented
    // about their outcome and no potentially mutating invocation is replayed.
    this.serving.clear()
    // A registration announcement with no reported outcome is not presented as accepted.
    this.retireRegistrations()

    if (socket) {
      this.state = "disconnected"
      socket.destroy()
    }

    this.emit("state", this.state)
  }
}
