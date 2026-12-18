/**
 * Native engine host: engine process lifecycle, TCP connection lifecycle and diagnostic
 * consumption.
 *
 * Diagnostics are delivered through the universal communication protocol over TCP, not
 * through standard output. The engine's diagnostic state machine publishes structured
 * records through the protocol boundary, this participant subscribes to them through the
 * ordinary logical invocation mechanism, and each record is fed into the existing
 * presentation-independent diagnostic model unchanged. The record contract, the model and
 * the diagnostic widget are reused as they are; nothing here redesigns them and no second
 * diagnostic subsystem exists. Ordinary engine logs are never parsed to reconstruct
 * diagnostic records.
 *
 * The five lifecycles are distinct and are kept distinct here:
 *
 *  - Engine process lifecycle: this host may own the native subprocess. It requests
 *    graceful shutdown through the executable's own stop semantics and never force-kills.
 *  - TCP connection lifecycle: establishing and losing a connection.
 *  - Protocol participant readiness: whether this participant has announced itself and is
 *    being served.
 *  - Extension lifecycle: disposing this host ends its subscriptions and connection.
 *  - Dashboard lifecycle: closing a dashboard, editor panel or chat view never terminates
 *    the engine.
 *
 * Connecting to an independently running engine is supported without assuming ownership of
 * that process: `manageProcess` false means this host only connects, and disconnecting from
 * it does not terminate it. No additional engine process is launched because an existing
 * endpoint is temporarily unavailable; establishment is retried within a bounded window and
 * then reported explicitly.
 *
 * The host never drives engine execution and never paces it. An absent, slow or disconnected
 * diagnostic consumer does not obstruct the engine.
 */

import { spawn, type ChildProcess } from "node:child_process"

import { NativeEngineDiagnosticModel, NATIVE_DIAGNOSTIC_LINE_PREFIX, type NativeEngineConnection, type NativeEngineDiagnosticView } from "../../common/native-engine-diagnostics"
import { DEFAULT_ENDPOINT_HOST, DEFAULT_ENDPOINT_PORT, NativeProtocolClient, type StreamEvent } from "../../native-protocol"
import { type ExtensionToolBridge } from "./tool-bridge"

/** The sustained protocol demonstration argument of the native engine. */
export const NATIVE_ENGINE_PROTOCOL_DEMO_ARGUMENT = "--protocol-demo"

/** Retained for compatibility with the interim standard-output demonstration. */
export const NATIVE_ENGINE_DIAGNOSTICS_DEMO_ARGUMENT = "--diagnostics-demo"

export interface NativeEngineHostOptions {
  /** Path of the native development executable. Optional when the host only connects. */
  executablePath?: string
  /** Argument list. Defaults to the sustained protocol demonstration. */
  arguments?: string[]
  /** Endpoint of the engine. Defaults to loopback on Moriarty's default port. */
  host?: string
  port?: number
  /**
   * Whether this host owns the engine subprocess. True means it may start and stop the
   * process. False means it only connects to an independently running engine, and
   * disconnecting never terminates that engine.
   */
  manageProcess?: boolean
  /** Bounded establishment window before a connection failure is reported. */
  establishmentWindowMs?: number
  /**
   * The universal tool bridge exposing the existing extension tool inventory to the engine.
   * Its capabilities are registered through the universal contract while this participant is
   * connected and retired when the connection ends, so obsolete registrations from an
   * earlier disconnected participant are never reintroduced.
   */
  toolBridge?: ExtensionToolBridge
}


export class NativeEngineDiagnosticHost {
  private readonly model = new NativeEngineDiagnosticModel()
  private readonly options: NativeEngineHostOptions
  private readonly manageProcess: boolean

  private child: ChildProcess | null = null
  private disposed = false

  private client: NativeProtocolClient
  private subscribed = false
  private spawnFailed = false
  private toolBridge: ExtensionToolBridge | null
  private bridgedCapabilities = 0

  public constructor(options: NativeEngineHostOptions) {
    this.options = options
    this.manageProcess = options.manageProcess ?? Boolean(options.executablePath)

    this.client = new NativeProtocolClient({
      host: options.host ?? DEFAULT_ENDPOINT_HOST,
      port: options.port ?? DEFAULT_ENDPOINT_PORT,
      participant: "moriarty-extension",
      establishmentWindowMs: options.establishmentWindowMs
    })
    this.toolBridge = options.toolBridge ?? null

    // The existing tool inventory is registered through the universal capability contract.
    // Registration happens before establishment, so the participant declares its
    // capabilities when it announces itself and the engine can discover and invoke them.
    if (this.toolBridge)
      this.bridgedCapabilities = this.toolBridge.register(this.client.capabilities())

    // Diagnostic records arrive as streamed information. Each record is fed into the
    // existing model through the established record contract, so the model, the records and
    // the widget are reused unchanged.
    this.client.on("stream", (event: StreamEvent) => this.consume(event))

    // The connection lifecycle is observed and published into the model, so the existing
    // presentation is unchanged and a subscription is established as soon as the participant
    // is ready.
    this.client.on("state", () => this.observeConnection())
  }

  private consume(event: StreamEvent): void {
    if (event.phase !== "chunk") return

    const content = event.content
    if (content === null || typeof content !== "object") return

    const record = content as Record<string, unknown>
    if (record.type !== "moriarty-diagnostic") return

    // The established framed record contract is reused, so no parsing of ordinary engine
    // output is involved and the model is unchanged.
    this.model.feed(NATIVE_DIAGNOSTIC_LINE_PREFIX + JSON.stringify(record) + "\n")
  }

  /**
   * Start the engine when this host owns it, then connect and subscribe. Returns false when
   * already running, disposed, or when a host-managed process could not be started.
   */
  public start(): boolean {
    if (this.disposed) return false

    if (this.manageProcess) {
      if (this.child) return false
      if (!this.spawn()) return false
    }

    this.connect()

    return true
  }

  /**
   * Connect to an engine that this host does not own. Returns false when disposed or already
   * connected.
   */
  public connect(): boolean {
    if (this.disposed) return false
    if (this.client.isConnected()) return true

    this.client.connect()

    return true
  }

  private spawn(): boolean
  {
    const executablePath = this.options.executablePath

    if (!executablePath)
    {
      // A host that does not own the process cannot spawn one, and no additional engine
      // process is launched because an endpoint is unavailable.
      this.spawnFailed = true
      return false
    }

    const engineArguments = this.options.arguments ?? [
      NATIVE_ENGINE_PROTOCOL_DEMO_ARGUMENT,
      `--protocol-port=${this.options.port ?? DEFAULT_ENDPOINT_PORT}`
    ]

    let spawned: ChildProcess

    try
    {
      spawned = spawn(executablePath, engineArguments, {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false
      })
    }
    catch
    {
      // A spawn failure is reported as such rather than silently accommodated.
      this.child = null
      this.spawnFailed = true
      this.model.setConnection("spawn-failed")
      return false
    }

    this.child = spawned
    this.spawnFailed = false

    spawned.on("error", () => {
      if (this.child === spawned) this.child = null
      this.spawnFailed = true
      this.model.setConnection("spawn-failed")
    })

    spawned.on("exit", () => {
      // The engine process lifecycle ends here. The connection lifecycle and the extension
      // lifecycle are separate, so nothing about a connection outcome is inferred from it.
      if (this.child === spawned) this.child = null
      this.model.setConnection("disconnected")
    })

    return true
  }

  /**
   * Request the engine to subscribe to diagnostic information through the ordinary logical
   * invocation mechanism. Called once the connection is established.
   */
  public subscribeDiagnostics(): void {
    if (this.subscribed || !this.client.isConnected()) return

    this.subscribed = true

    // A subscription is an ordinary invocation. Nothing here invents an outcome: if no
    // answer arrives, the subscription simply is not established.
    void this.client.invoke("diagnostics.subscribe", {}).then((outcome) => {
      if (!outcome.succeeded) this.subscribed = false
    })
  }

  /**
   * Request graceful shutdown of a host-managed engine process. An independently running
   * engine is never terminated: this only disconnects.
   */
  public stop(): void {
    this.client.dispose()
    this.subscribed = false

    if (!this.manageProcess || !this.child) return

    // Graceful shutdown through the executable's own stop semantics. Nothing is force-killed.
    this.child.kill("SIGTERM")
  }

  /** True when a host-managed engine process is running. */
  public running(): boolean {
    return this.child !== null
  }

  /** True when the TCP connection to the engine is established. */
  public connected(): boolean {
    return this.client.isConnected()
  }

  public view(): NativeEngineDiagnosticView {
    return this.model.view()
  }

  public subscribe(listener: (view: NativeEngineDiagnosticView) => void): () => void {
    return this.model.subscribe(listener)
  }

  public connectionState(): NativeEngineConnection {
    return this.model.connectionState()
  }

  /**
   * Publish the connection state observed from the protocol into the model, so the existing
   * presentation is unchanged. Called by the state listener installed in the constructor.
   */
  public observeConnection(): void {
    const state = this.client.connectionState()

    if (state === "connected") {
      // The bridged inventory is (re)established with this connection, so a reconnecting
      // participant declares its current state rather than an obsolete one.
      if (this.toolBridge && this.bridgedCapabilities === 0)
        this.bridgedCapabilities = this.toolBridge.register(this.client.capabilities())

      this.model.setConnection("connected")
      this.subscribeDiagnostics()
      return
    }

    // Retired with the connection: capabilities this participant provided no longer exist,
    // and a stale registration must never be answerable afterwards.
    if (this.toolBridge && this.bridgedCapabilities > 0)
      this.bridgedCapabilities -= this.toolBridge.retire(this.client.capabilities())

    if (this.spawnFailed) {
      this.model.setConnection("spawn-failed")
      return
    }

    this.model.setConnection("disconnected")
  }

  /** The number of extension capabilities currently registered through the universal contract. */
  public bridgedCapabilityCount(): number {
    return this.bridgedCapabilities
  }

  public dispose(): void {
    this.disposed = true

    // Disposing ends this participant's subscriptions and connection. It terminates a
    // host-managed process only; an independently running engine keeps operating.
    this.stop()
    this.model.setConnection("disconnected")
  }
}

export { NATIVE_DIAGNOSTIC_LINE_PREFIX }