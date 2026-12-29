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
 *    graceful shutdown through the executable's own stop semantics and never force-kills
 *    immediately; a bounded fallback applies only to a child that does not respond to the
 *    graceful request.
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
 * then reported explicitly. A connection that is lost after establishment is re-attempted
 * within a bounded reconnection window and then reported explicitly rather than silently
 * retried forever.
 *
 * The participant identity is unique per extension instance, so several Moriarty worktrees
 * and extension instances never collide on the engine's participant routing, and an
 * instance only ever terminates the subprocess it spawned itself.
 *
 * The host never drives engine execution and never paces it. An absent, slow or disconnected
 * diagnostic consumer does not obstruct the engine.
 */

import { spawn, type ChildProcess } from "node:child_process"

import { NativeEngineDiagnosticModel, NATIVE_DIAGNOSTIC_LINE_PREFIX, type NativeEngineConnection, type NativeEngineDiagnosticView, type NativeEngineOperationalView } from "../../common/native-engine-diagnostics"
import { DEFAULT_ENDPOINT_HOST, DEFAULT_ENDPOINT_PORT, NativeProtocolClient, type CapabilityRegistration, type CapabilityRegistrationState, type StreamEvent } from "../../native-protocol"
import { capabilitySyncChanged, type ExtensionToolBridge } from "./tool-bridge"
import { type RemoteExecutionAuthorizationState, type RemoteExecutionAuthorizationStore } from "./execution-authorization"
import { NativeInferenceService } from "./inference-service"
import { NativeSessionContextService } from "./session-context-service"
import { NativeAgentChatService } from "./agent-chat-service"
import { type ManagedEngineProviderCatalogEntry } from "./provider-configuration"
import { WorkspaceProjectRegistrar, type WorkspaceAssociation } from "./workspace-registration"
import { logger } from "../../common/logger"


/** The sustained protocol demonstration argument of the native engine. */
export const NATIVE_ENGINE_PROTOCOL_DEMO_ARGUMENT = "--protocol-demo"

/** Retained for compatibility with the interim standard-output demonstration. */
export const NATIVE_ENGINE_DIAGNOSTICS_DEMO_ARGUMENT = "--diagnostics-demo"

/** The production startup argument of the native engine. */
export const NATIVE_ENGINE_PRODUCTION_ARGUMENT = "--engine"

/**
 * Production startup arguments for a managed engine launch. The provider
 * configuration is handed through the engine's documented explicit path when
 * one is named; a resolver function is evaluated fresh, so provider edits are
 * picked up by the next launch. The existing provider configuration remains
 * the authority; nothing is duplicated here.
 */
export const nativeEngineProductionArguments = (options: {
  port?: number
  storageRoot?: string
  configFile?: string
  providerConfiguration?: string | (() => string)
}): string[] =>
{
  const engineArguments = [NATIVE_ENGINE_PRODUCTION_ARGUMENT, `--engine-port=${options.port ?? DEFAULT_ENDPOINT_PORT}`]

  if (options.storageRoot)
    engineArguments.push(`--engine-storage-root=${options.storageRoot}`)

  if (options.configFile)
    engineArguments.push(`--engine-config=${options.configFile}`)

  if (options.providerConfiguration !== undefined)
  {
    const providerConfiguration = typeof options.providerConfiguration === "function"
      ? options.providerConfiguration()
      : options.providerConfiguration

    if (providerConfiguration.length > 0)
      engineArguments.push(`--providers-config=${providerConfiguration}`)
  }

  return engineArguments
}

export interface NativeEngineHostOptions {
  /** Path of the native development executable. Optional when the host only connects. */
  executablePath?: string
  /** Argument list. Defaults to the sustained protocol demonstration. */
  arguments?: string[]
  /** Endpoint of the engine. Defaults to loopback on Moriarty's default port. */
  host?: string
  port?: number
  /**
   * Mission 11.8: the canonical workspace root this participant declares when it
   * connects to the engine. The engine resolves it against the established project
   * registry; an unregistered or ambiguous identity is reported explicitly and
   * never implicitly associated with another project.
   */
  workspaceRoot?: string
  /**
   * Whether this host owns the engine subprocess. True means it may start and stop the
   * process. False means it only connects to an independently running engine, and
   * disconnecting never terminates that engine.
   */
  manageProcess?: boolean
  /** Bounded establishment window before a connection failure is reported. */
  establishmentWindowMs?: number
  /**
   * Launch the engine's production startup instead of the demonstration mode. Storage
   * root and configuration file are passed to the production startup when named.
   */
  production?: boolean
  /** The engine's isolated storage root (database scopes and capability base directory). */
  storageRoot?: string
  /** The engine configuration file selected for the production startup. */
  configFile?: string
  /** Bounded wait for a graceful child shutdown before the fallback termination. */
  shutdownGraceMs?: number
  /** Bounded reconnection window after an established connection is lost. */
  reconnectWindowMs?: number
  /**
   * The universal tool bridge exposing the existing extension tool inventory to the engine.
   * Its capabilities are registered through the universal contract while this participant is
   * connected and retired when the connection ends, so obsolete registrations from an
   * earlier disconnected participant are never reintroduced.
   */
  toolBridge?: ExtensionToolBridge
  /**
   * The configured remote execution authorization store, reported as an observed fact
   * about what the operator authorized (Week52 Assignment 5, D8). Nothing is inferred from
   * the connection or from any legacy chat session.
   */
  executionAuthorization?: RemoteExecutionAuthorizationStore
  /**
   * The provider configuration handed to a managed engine at launch.
   * The existing provider configuration remains the authority.
   */
  providerConfiguration?: string | (() => string)
  /** Human-readable configured provider catalog exposed to native operator widgets. */
  providerCatalog?: () => ManagedEngineProviderCatalogEntry[]
}

/** Participant identity counter: unique across instances of this extension host. */
let hostInstanceCount = 0

export class NativeEngineDiagnosticHost {
  private readonly model = new NativeEngineDiagnosticModel()
  private readonly inferenceService = new NativeInferenceService()
  private readonly sessionContextService = new NativeSessionContextService()
  private readonly agentChatService = new NativeAgentChatService()
  private readonly options: NativeEngineHostOptions
  private readonly manageProcess: boolean
  private readonly participant: string

  private child: ChildProcess | null = null
  private processStartedAtMs = 0
  private disposed = false

  /** True while a start or connect was requested and not subsequently stopped. */
  private intentActive = false
  private previouslyConnected = false

  private client: NativeProtocolClient | null = null
  private subscribed = false
  private spawnFailed = false
  private lastError = ""
  private nativeCapabilityCount = 0
  private toolBridge: ExtensionToolBridge | null
  private bridgedCapabilities = 0
  /** Week52 Assignment 3: the workspace project association resolver. */
  private readonly workspaceRegistration = new WorkspaceProjectRegistrar()
  private readonly executionAuthorization: RemoteExecutionAuthorizationStore | null

  /**
   * The most recent capability registration outcome. Distinct from the connection state:
   * an established connection is not a registered capability inventory (Week52
   * Assignment 5, D7).
   */
  private registrationState: CapabilityRegistrationState = "not-announced"
  private registrationFailure: { code: string; message: string } | null = null

  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectDeadlineAt = 0
  private killFallbackTimer: NodeJS.Timeout | null = null
  private inventoryUnsubscribe: (() => void) | null = null

  public constructor(options: NativeEngineHostOptions) {
    this.options = options
    this.manageProcess = options.manageProcess ?? Boolean(options.executablePath)
    this.participant = `moriarty-extension-${process.pid}-${++hostInstanceCount}`

    this.toolBridge = options.toolBridge ?? null
    this.executionAuthorization = options.executionAuthorization ?? null

    // The existing tool inventory is registered through the universal capability contract.
    // Registration happens before establishment, so the participant declares its
    // capabilities when it announces itself and the engine can discover and invoke them.
    if (this.toolBridge)
      this.bridgedCapabilities = this.toolBridge.register(this.ensureClient().capabilities())
  }

  private ensureClient(): NativeProtocolClient {
    if (this.client) return this.client

    const client = new NativeProtocolClient({
      host: this.options.host ?? DEFAULT_ENDPOINT_HOST,
      port: this.options.port ?? DEFAULT_ENDPOINT_PORT,
      participant: this.participant,
      establishmentWindowMs: this.options.establishmentWindowMs,
      workspaceRoot: this.options.workspaceRoot
    })

    // Diagnostic records arrive as streamed information. Each record is fed into the
    // existing model through the established record contract, so the model, the records and
    // the widget are reused unchanged.
    client.on("stream", (event: StreamEvent) => this.consume(event))

    // The connection lifecycle is observed and published into the model, so the existing
    // presentation is unchanged and a subscription is established as soon as the participant
    // is ready.
    client.on("state", () => this.observeConnection())

    // Capability registration is observed distinctly from connection establishment: an
    // established connection says nothing about whether the peer accepted the declared
    // inventory, and a rejection reports its actual reason instead of arriving as an
    // unrecognized response (Week52 Assignment 5, D7).
    client.on("registration", (registration: CapabilityRegistration) => {
      this.registrationState = registration.state
      this.registrationFailure =
        registration.failure === null ? null : { code: registration.failure.code, message: registration.failure.message }

      if (registration.state === "rejected") {
        // A rejected registration is never reported as available: the capabilities the peer
        // refused cannot be served through it, so the reported count is zero while the
        // reason that actually occurred is retained.
        this.bridgedCapabilities = 0

        logger.warn(
          `Capability registration rejected: ${registration.failure?.message ?? "the cause was not reported"}; the declared capabilities are not reported as available`
        )
      } else if (this.toolBridge) this.bridgedCapabilities = this.toolBridge.capabilityCount()
      this.model.publish()
    })

    // The operator interfaces consume this same connection; no second transport exists.
    this.inferenceService.attach(client)
    this.sessionContextService.attach(client)
    this.agentChatService.attach(client)
    this.workspaceRegistration.attach(client)
    // Week52 Assignment 3 correction: the registration declares the same
    // workspace root the connection carries, so the resolver acts against the
    // open workspace instead of an undeclared scope. Without this the
    // registration always reports that no workspace root is declared.
    this.workspaceRegistration.setWorkspaceRoot(this.options.workspaceRoot ?? "")
    this.client = client

    return client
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

    if (this.manageProcess)
    {
      if (this.child) return false

      // A fresh start supersedes a previous failed attempt: the stale connection
      // and its subscription are dropped, so a fresh participant connects to the
      // new engine instead of remaining attached to whatever the previous
      // attempt reached — a plain listener on the port would otherwise keep the
      // stale TCP connection alive and the new engine would never be reached.
      if (this.client)
      {
        this.client.dispose()
        this.client = null
        this.subscribed = false
      }

      if (!this.spawn()) return false
    }

    this.intentActive = true
    this.ensureClient().connect()

    return true
  }

  /**
   * Connect to an engine that this host does not own. Returns false when disposed or already
   * connected.
   */
  public connect(): boolean {
    if (this.disposed) return false
    if (this.client?.isConnected()) return true

    this.intentActive = true
    this.ensureClient().connect()

    return true
  }

  private defaultArguments(): string[] {
    if (this.options.production)
      return nativeEngineProductionArguments(this.options)

    return [NATIVE_ENGINE_PROTOCOL_DEMO_ARGUMENT, `--protocol-port=${this.options.port ?? DEFAULT_ENDPOINT_PORT}`]
  }

  private spawn(): boolean
  {
    const executablePath = this.options.executablePath

    if (!executablePath)
    {
      // A host that does not own the process cannot spawn one, and no additional engine
      // process is launched because an endpoint is unavailable.
      this.spawnFailed = true
      this.lastError = "no engine executable is configured or discoverable"
      return false
    }

    const engineArguments = this.options.arguments ?? this.defaultArguments()

    let spawned: ChildProcess

    try
    {
      spawned = spawn(executablePath, engineArguments, {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false
      })
    }
    catch (error)
    {
      // A spawn failure is reported as such rather than silently accommodated.
      this.child = null
      this.spawnFailed = true
      this.lastError = `the engine process could not be spawned: ${error instanceof Error ? error.message : String(error)}`
      this.model.setConnection("spawn-failed")
      return false
    }

    this.child = spawned
    this.spawnFailed = false
    this.processStartedAtMs = Date.now()
    this.model.publish()
    // A successfully spawned process supersedes the previous attempt's reported
    // outcome, so a stale startup or termination error is not presented as current.
    this.lastError = ""

    // Ordinary engine output is consumed as it arrives: the bounded model tail keeps it,
    // and the engine's explicit bind-failure report reaches the operational error field.
    spawned.stdout?.on("data", (chunk: Buffer) => this.model.feed(String(chunk)))
    spawned.stderr?.on("data", (chunk: Buffer) => {
      const lines = String(chunk).split("\n").map((line) => line.trim()).filter((line) => line.length > 0)
      if (lines.length > 0) this.lastError = lines[lines.length - 1]
    })

    spawned.on("error", (error: Error) => {
      if (this.child === spawned) this.child = null
      this.spawnFailed = true
      this.lastError = `the engine process could not be started: ${error.message}`
      this.model.setConnection("spawn-failed")
    })

    spawned.on("exit", (code, signal) => {
      // The engine process lifecycle ends here. The connection lifecycle and the extension
      // lifecycle are separate, so nothing about a connection outcome is inferred from it.
      const owned = this.child === spawned
      this.child = null
      this.processStartedAtMs = 0

      if (owned && code !== 0 && code !== null)
        this.lastError = `the engine process exited with code ${code}; if the port is occupied another engine instance is already listening on it`
      else if (owned && signal)
        this.lastError = `the engine process terminated by signal ${signal}`

      this.model.setConnection("disconnected")
    })

    return true
  }

  /**
   * Request the engine to subscribe to diagnostic information through the ordinary logical
   * invocation mechanism. Called once the connection is established.
   */
  public subscribeDiagnostics(): void {
    if (!this.client || this.subscribed || !this.client.isConnected()) return

    this.subscribed = true

    // A subscription is an ordinary invocation. Nothing here invents an outcome: if no
    // answer arrives, the subscription simply is not established.
    void this.client.invoke("diagnostics.subscribe", {}).then((outcome) => {
      if (!outcome.succeeded) this.subscribed = false
    })
  }

  /**
   * Request graceful shutdown of a host-managed engine process. An independently running
   * engine is never terminated: this only disconnects. A bounded fallback applies only to
   * an owned child that does not respond to the graceful request.
   */
  public stop(): void {
    this.intentActive = false
    this.unsubscribeInventoryChanges()
    this.inferenceService.detach()
    this.sessionContextService.detach()
    this.agentChatService.detach()
    this.workspaceRegistration.detach()
    this.client?.dispose()
    this.client = null
    this.subscribed = false

    if (!this.manageProcess || !this.child) {
      this.model.publish()
      return
    }

    // Graceful shutdown through the executable's own stop semantics. Nothing is force-killed
    // immediately; the fallback is bounded and only for an unresponsive child.
    this.model.publish()
    const child = this.child
    child.kill("SIGTERM")

    const graceMs = this.options.shutdownGraceMs ?? 5000
    this.killFallbackTimer = setTimeout(() => {
      this.killFallbackTimer = null
      if (this.child === child) {
        this.lastError = "the engine did not shut down gracefully within the bounded wait; a fallback termination was applied"
        this.child.kill("SIGKILL")
      }
    }, graceMs)
  }

  /** Disconnect without terminating anything. An independently running engine keeps operating. */
  public disconnect(): void {
    this.intentActive = false
    this.unsubscribeInventoryChanges()
    this.cancelReconnection()
    this.workspaceRegistration.detach()
    this.client?.dispose()
    this.subscribed = false
    this.client = null
    this.model.publish()
  }

  /** Reconnect to an external engine without owning or terminating the process. */
  public reconnect(): boolean {
    if (this.manageProcess) return this.restart()
    this.disconnect()
    return this.connect()
  }

  /** Stop an owned engine and start it again, reporting the port release delay explicitly. */
  /** Stop an owned engine and start it again once the old process has settled. */
  public restart(): boolean {
    this.stop()

    // The owned process settles before a new engine binds the endpoint. The wait is
    // bounded and reported rather than looping silently.
    let attempts = 0
    const attempt = (): void => {
      if (this.disposed) return
      if (this.child)
      {
        if (++attempts >= 40)
        {
          this.lastError = "the engine process did not finish shutting down for the restart"
          return
        }
        setTimeout(attempt, 250)
        return
      }
      this.start()
    }
    setTimeout(attempt, 250)
    return true
  }
  /** True when a host-managed engine process is running. */
  public running(): boolean {
    return this.child !== null
  }

  /** True when the TCP connection to the engine is established. */
  public connected(): boolean {
    return this.client?.isConnected() ?? false
  }

  /** The operator inference test service sharing this host's engine connection. */
  public inference(): NativeInferenceService
  {
    return this.inferenceService
  }

  /** The operator session and context service sharing this host's engine connection. */
  public sessionContext(): NativeSessionContextService
  {
    return this.sessionContextService
  }
  public providerCatalog(): ManagedEngineProviderCatalogEntry[]
  {
    return this.options.providerCatalog?.() ?? []
  }

  public agentChat(): NativeAgentChatService
  {
    return this.agentChatService
  }

  public lifecycleState(): "stopped" | "starting" | "connecting" | "connected" | "failure" | "disconnected" {
    if (this.connected()) return "connected"
    if (this.spawnFailed) return "failure"
    if (this.lastError) return "failure"
    if (this.intentActive)
      return this.manageProcess && this.child ? "starting" : "connecting"
    if (this.child) return "starting"
    if (this.model.connectionState() === "disconnected") return "disconnected"
    return "stopped"
  }

  public view(): NativeEngineDiagnosticView
  {
    return this.model.view()
  }

  public subscribe(listener: (view: NativeEngineDiagnosticView) => void): () => void {
    return this.model.subscribe(listener)
  }

  public connectionState(): NativeEngineConnection {
    return this.model.connectionState()
  }

  /** The operational view assembled from observed facts only. */
  public operational(): NativeEngineOperationalView {
    return {
      hostingMode: this.manageProcess ? "managed" : "external",
      endpoint: `${this.options.host ?? DEFAULT_ENDPOINT_HOST}:${this.options.port ?? DEFAULT_ENDPOINT_PORT}`,
      participant: this.participant,
      processRunning: this.child !== null,
      processPid: this.child?.pid ?? null,
      processStartedAtMs: this.processStartedAtMs,
      lifecycle: this.lifecycleState(),
      connection: this.model.connectionState(),
      lastError: this.lastError,
      bridgedCapabilityCount: this.bridgedCapabilities,
      nativeCapabilityCount: this.nativeCapabilityCount,
      diagnosticSubscribed: this.subscribed,
      // The capability registration outcome, distinct from the connection state. A
      // rejected registration carries its actual reported reason and is never presented
      // as available capabilities.
      capabilityRegistration: {
        state: this.registrationState,
        failure: this.registrationFailure
      },
      // The configured remote execution authorization state, as configured.
      ...(this.executionAuthorization
        ? { remoteExecutionAuthorization: this.executionAuthorization.state() }
        : {})
    }
  }

  /** The most recent capability registration outcome, distinct from the connection state. */
  public capabilityRegistrationState(): CapabilityRegistrationState {
    return this.registrationState
  }

  /** The reported reason when the last capability registration was rejected; null otherwise. */
  public capabilityRegistrationFailure(): { code: string; message: string } | null {
    return this.registrationFailure
  }

  /** The configured remote execution authorization state; null when none is configured. */
  public remoteExecutionAuthorization(): RemoteExecutionAuthorizationState | null {
    return this.executionAuthorization?.state() ?? null
  }

  /**
   * Publish the connection state observed from the protocol into the model, so the existing
   * presentation is unchanged. Called by the state listener installed on the client.
   */
  public observeConnection(): void {
    const client = this.client
    if (!client) return

    const state = client.connectionState()

    if (state === "connected") {
      this.previouslyConnected = true
    // The established connection supersedes previously reported startup and
    // connection failures; they are no longer current facts.
    this.lastError = ""

      // The bridged inventory is (re)established with this connection. The declarations
      // were established independently of the legacy chat lifecycle at activation, so
      // the registration carries the current inventory when the participant connects.
      // Later inventory changes are tracked through the authoritative registry's own
      // change events (Mission 11.8 completion), not a periodic re-sync interval.
      if (this.toolBridge)
      {
        const sync = this.toolBridge.sync(client.capabilities())
        this.bridgedCapabilities = this.toolBridge.capabilityCount()
        if (capabilitySyncChanged(sync)) client.announceCapabilities()
        this.subscribeInventoryChanges()
      }

      this.model.setConnection("connected")
      this.subscribeDiagnostics()

      // Discovery through the ordinary catalog request: the native capability count is an
      // observed fact about what the engine actually provides.
      void client.discover().then((outcome) => {
        if (outcome.succeeded && this.client === client)
          this.nativeCapabilityCount = outcome.declarations.length
          this.model.publish()
      })
      // Week52 Assignment 3: the workspace project association is established
      // through the existing projects capability on every connection
      // establishment. The engine's registration is idempotent, so a
      // reconnection resolves the existing project instead of duplicating it.
      void this.registerWorkspaceProject()
      return
    }

    // Retired with the connection: capabilities this participant provided no longer exist,
    // and a stale registration must never be answerable afterwards. The inventory-change
    // subscription ends with the connection: there is nothing to track while disconnected.
    this.unsubscribeInventoryChanges()
    if (this.toolBridge && this.bridgedCapabilities > 0)
      this.bridgedCapabilities -= this.toolBridge.retire(client.capabilities())

    this.nativeCapabilityCount = 0

    if (this.spawnFailed) {
      this.model.setConnection("spawn-failed")
      return
    }

    this.model.setConnection("disconnected")

    // A connection that was established and then lost is re-attempted within the bounded
    // reconnection window while this host's intent remains active. It is then reported
    // explicitly rather than silently retried forever.
    if (this.intentActive && !this.disposed && this.previouslyConnected)
      this.scheduleReconnection()
  }

  /**
   * Week52 Assignment 3: resolve or register the Alice project associated with
   * the open workspace through the existing projects capability. The outcome is
   * reported truthfully: success retains the authoritative project identifier
   * the engine returned or resolved; failure reports the engine's own cause and
   * invents no identifier.
   */
  private async registerWorkspaceProject(): Promise<void>
  {
    const association = await this.workspaceRegistration.register()

    if (association.state === "resolved" || association.state === "registered")
      logger.info(`Workspace project association ${association.state}: ${association.projectId} for ${association.workspaceRoot}`)
    else if (association.state === "failed")
      logger.warn(`Workspace project registration failed: ${association.failure?.message ?? "the cause was not reported"}; no association is invented`)
  }

  /** The current workspace project association snapshot. */
  public workspaceAssociation(): WorkspaceAssociation
  {
    return this.workspaceRegistration.associationSnapshot()
  }

  /**
   * Handle a workspace change through the existing connection lifecycle: the
   * declared root is updated, the association for the previous root is retired
   * rather than reused for another workspace, and while connected the scope is
   * re-announced so the engine resolves the current root, and the new
   * association is established. Registration remains idempotent: an
   * already-registered workspace is reported, never duplicated.
   */
  public updateWorkspaceRoot(workspaceRoot: string): void
  {
    if (this.options.workspaceRoot === workspaceRoot) return

    this.options.workspaceRoot = workspaceRoot

    this.workspaceRegistration.setWorkspaceRoot(workspaceRoot)

    const client = this.client
    if (!client) return

    client.setWorkspaceRoot(workspaceRoot)

    if (!client.isConnected()) return

    // The registration re-announces the declared scope so the engine resolves
    // the current root at selection time. An emptied inventory retracts instead
    // of announcing a registration without declarations.
    if (client.capabilities().capabilityCount() > 0)
      client.announceCapabilities()
    else
      client.retractCapabilities()

    void this.registerWorkspaceProject()
  }

  private scheduleReconnection(): void {
    if (this.reconnectTimer || !this.client) return

    const windowMs = this.options.reconnectWindowMs ?? 30000
    this.reconnectDeadlineAt = Date.now() + windowMs

    this.reconnectTimer = setInterval(() => {
      const client = this.client
      if (!client || !this.intentActive || this.disposed) {
        this.cancelReconnection()
        return
      }

      if (client.isConnected()) {
        this.cancelReconnection()
        return
      }

      if (Date.now() >= this.reconnectDeadlineAt) {
        this.cancelReconnection()
        this.lastError = "the engine connection was lost and the bounded reconnection window expired"
        return
      }

      client.connect()
    }, 1000)
  }

  private cancelReconnection(): void {
    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  /**
   * Track the authoritative inventory through its own change events and re-register
   * when it changes (Mission 11.8 completion). Growth, removal and contract change
   * are all accounted for: an emptied inventory retracts the participant's
   * registrations so nothing stale remains answerable, and any other change
   * re-announces the current inventory through the universal registration contract.
   */
  private onInventoryChange(): void
  {
    const client = this.client
    if (!client || !this.toolBridge || !client.isConnected()) return

    const sync = this.toolBridge.sync(client.capabilities())
    this.bridgedCapabilities = this.toolBridge.capabilityCount()

    if (this.bridgedCapabilities === 0)
    {
      if (capabilitySyncChanged(sync)) client.retractCapabilities()
      return
    }

    if (capabilitySyncChanged(sync)) client.announceCapabilities()
  }

  private subscribeInventoryChanges(): void
  {
    if (!this.toolBridge || this.inventoryUnsubscribe) return
    this.inventoryUnsubscribe = this.toolBridge.subscribeInventoryChange(() => this.onInventoryChange())
  }

  private unsubscribeInventoryChanges(): void
  {
    if (this.inventoryUnsubscribe)
    {
      this.inventoryUnsubscribe()
      this.inventoryUnsubscribe = null
    }
  }

  /** The number of extension capabilities currently registered through the universal contract. */
  public bridgedCapabilityCount(): number {
    return this.bridgedCapabilities
  }

  /** The participant identity this instance announces when it connects, so capability
   *  provider provenance can name the participant that executes on its behalf. */
  public participantIdentity(): string
  {
    return this.participant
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