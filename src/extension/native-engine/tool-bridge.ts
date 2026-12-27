/**
 * The universal TypeScript tool bridge (Assignment 8).
 *
 * One generic dispatcher over the existing Moriarty hierarchical tool registry. It
 * discovers the registered namespaces and resources, derives their capability declarations
 * from the contracts already registered there, and translates a canonical logical invocation
 * into the registry's own invocation. There is no per-tool protocol handler and no second
 * capability catalog requiring manual synchronization with the existing inventory: the
 * declarations come from the registry itself, so a newly registered tool becomes available
 * without touching this bridge, the transport or the controller.
 *
 * Existing asynchronous execution is preserved. A bridged tool is awaited, so several
 * invocations remain outstanding independently and the dispatch opportunity returns promptly
 * rather than waiting for any of them. Incremental information is published through the
 * serving emitter, and a capability that settles later does so through the same correlated
 * contract.
 *
 * The bridge takes a registry instance rather than the production-bound singleton, so
 * reusable registry functionality is separated from its bound service environment. Nothing
 * here starts a second agentic loop, and nothing here injects experimental work into
 * production conversation, evidence or managed execution state.
 *
 * The logical capability identity is independent of the implementation language, the hosting
 * process, the network transport, the serialization format and any model-specific tool-call
 * syntax. No historical twinny_* naming appears in the capability contract.
 */

import {
  MoriartyHierarchyRegistry,
  type MoriartyInventoryChange,
  type MoriartyInvocation,
  type MoriartyMethodContract,
  type MoriartyNamespaceContract,
  type MoriartyParameterContract,
  type MoriartyResourceContract
} from "../hierarchical/registry"

import {
  type CapabilityDeclaration,
  type CapabilityImplementation,
  type CapabilityRegistry,
  type InvocationOutcome,
  type InvocationRequest,
  type OperationDeclaration,
  type ParameterDeclaration,
  type ParameterType,
  type ProtocolFailure,
  type ProtocolFailureCode,
  type ResourceDeclaration
} from "../../native-protocol"

/**
 * Reporting information, not part of the functional contract: where the capability is
 * implemented and which environment its operations act against. Native capabilities report
 * the engine host; bridged ones report the extension host. The distinction is therefore
 * discoverable without any consumer having to know it.
 */
export const EXTENSION_TOOL_ORIGIN = "typescript-extension-host"

export interface ExtensionToolBridgeOptions {
  /** Where the capability is implemented. Defaults to the extension host. */
  origin?: string
  /**
   * Consulted before every engine-originated invocation is dispatched (Week52
   * Assignment 3 capability safety). Returns null to allow the invocation or a
   * structured refusal. A refused invocation is never executed: the bridge does
   * not silently expose execution through an unconditional authorization path.
   * Legacy chat invocations do not pass through this bridge, so they are unaffected.
   */
  authorizationGate?: (request: InvocationRequest) => ProtocolFailure | null
}
/**
 * The registration-state change of one synchronization: the namespaces added,
 * removed or contract-changed. Registration accounts for removed and changed
 * capabilities, not merely inventory growth (Mission 11.8 completion).
 */
export interface CapabilityInventorySync
{
  added: string[]
  removed: string[]
  changed: string[]
}

/** Whether one synchronization changed any registration state. */
export const capabilitySyncChanged = (sync: CapabilityInventorySync): boolean =>
  sync.added.length > 0 || sync.removed.length > 0 || sync.changed.length > 0

/** Tool-level failure codes the universal contract can name directly. */
const DIRECT_CODES: readonly ProtocolFailureCode[] = [
  "INVALID_ARGUMENT",
  "UNKNOWN_OPERATION",
  "CANCELLED",
  "CAPACITY_EXHAUSTED",
  "OUTSTANDING_LIMIT"
]

/**
 * One tool failure translated into the universal structured failure.
 *
 * The tool's own code is preserved in the message, so no cause is lost, while the reported
 * code remains one the protocol actually defines. An unmappable code is reported as an
 * internal condition rather than invented as something else.
 */
export const translateToolFailure = (error: unknown): ProtocolFailure => {
  const source = (error && typeof error === "object" ? error : {}) as Record<string, unknown>

  const code = typeof source.code === "string" ? source.code : ""
  const message = typeof source.message === "string" ? source.message : ""
  const recovery = typeof source.recovery === "string" ? source.recovery : ""

  const described = code.length > 0 ? `${code}: ${message}` : message
  const detail = recovery.length > 0 ? `${described} (${recovery})` : described

  let reported: ProtocolFailureCode = "INTERNAL"

  if (DIRECT_CODES.includes(code as ProtocolFailureCode)) reported = code as ProtocolFailureCode
  else if (code === "UNKNOWN_METHOD") reported = "UNKNOWN_OPERATION"
  else if (code === "MISSING_ARGUMENT" || code === "INVALID_ARGUMENT") reported = "INVALID_ARGUMENT"

  return {
    code: reported,
    message: detail,
    retryable: source.retryable === true,
    // A refusal before execution states that nothing was executed; a tool reporting an
    // executed failure keeps that fact.
    executed: source.executed === true
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value)

/**
 * One tool result translated into the universal outcome. The existing envelope contract is
 * reused as it is; a plain value is carried unchanged rather than re-wrapped.
 */
export const translateToolResult = (received: unknown): InvocationOutcome => {
  if (!isPlainObject(received))
    return { succeeded: true, resultType: "", result: received }

  const envelope = received as Record<string, unknown>

  if (envelope.ok === false)
    return {
      succeeded: false,
      resultType: "",
      result: null,
      error: translateToolFailure(envelope.error)
    }

  if (envelope.ok === true)
    return {
      succeeded: true,
      resultType: typeof envelope.resultType === "string" ? envelope.resultType : "",
      result: "result" in envelope ? envelope.result : envelope
    }

  // A value that is neither envelope nor failure is carried as it was produced.
  return { succeeded: true, resultType: "", result: received }
}

const parameterFor = (
  tools: MoriartyHierarchyRegistry,
  parameter: MoriartyParameterContract
): ParameterDeclaration => {
  const declared = parameter.type ?? tools.getParameter(parameter.name)?.type

  const declaration: ParameterDeclaration = {
    name: parameter.name,
    // An undeclared type falls back to the registered parameter vocabulary, and an
    // unregistered one is reported by the shared validation rather than guessed.
    type: (declared ?? "string") as ParameterType,
    description: parameter.description ?? "",
    required: parameter.optional !== true
  }

  if (parameter.default !== undefined) {
    declaration.hasDefault = true
    declaration.defaultValue = parameter.default
  }

  return declaration
}

const operationFor = (
  tools: MoriartyHierarchyRegistry,
  method: MoriartyMethodContract,
  receiverDependent: boolean
): OperationDeclaration => ({
  name: method.name,
  description: method.purpose,
  resultType: method.resultType,
  parameters: method.parameters.map((parameter) => parameterFor(tools, parameter)),
  streamed: false,
  receiverDependent
})

const resourceFor = (
  tools: MoriartyHierarchyRegistry,
  resource: MoriartyResourceContract
): ResourceDeclaration => ({
  name: resource.name,
  description: resource.purpose,
  // The parameter that discriminates a receiver instance. A resource without one is not
  // receiver-dependent, so nothing is forced onto it.
  selectorParameter: resource.selector?.parameter ?? "",
  operations: resource.methods.map((method) => operationFor(tools, method, true))
})

/**
 * Derive one capability declaration from an already registered hierarchical namespace.
 *
 * Nothing is hand-maintained here: the description, the parameter contract and the
 * hierarchical names come from the registry's own contracts, so hierarchical semantics are
 * preserved rather than flattened into function names.
 */
export const declarationForNamespace = (
  tools: MoriartyHierarchyRegistry,
  namespace: MoriartyNamespaceContract,
  origin: string
): CapabilityDeclaration => {
  const declaration: CapabilityDeclaration = {
    namespace: namespace.name,
    description: namespace.purpose,
    origin,
    // Mission 11.8 capability precedence: bridged operations execute in the
    // extension host against the participant's own workspace, so they explicitly
    // require a project-bound participant implementation rather than a native
    // engine-wide implementation. The distinction belongs to registration and
    // routing, never to the model.
    participantRequired: true,
    operations: [],
    resources: []
  }

  for (const method of namespace.methods)
    declaration.operations.push(operationFor(tools, method, false))

  for (const resource of namespace.resources ?? [])
    declaration.resources.push(resourceFor(tools, resource))

  return declaration
}

/**
 * The universal tool bridge. It registers one capability per hierarchical namespace of the
 * registry it was given, and every operation of that namespace is served by the same generic
 * dispatch.
 */
export class ExtensionToolBridge {
  private readonly tools: MoriartyHierarchyRegistry
  private readonly origin: string
  private readonly registeredNamespaces = new Set<string>()
  private refusedRegistrations = 0

  private readonly authorizationGate: ExtensionToolBridgeOptions["authorizationGate"]

  public constructor(tools: MoriartyHierarchyRegistry, options: ExtensionToolBridgeOptions = {}) {
    this.tools = tools
    this.origin = options.origin ?? EXTENSION_TOOL_ORIGIN
    this.authorizationGate = options.authorizationGate
  }

  /** The declarations derived from the registry's current contracts. */
  public declarations(): CapabilityDeclaration[] {
    const declarations: CapabilityDeclaration[] = []

    for (const namespace of this.tools.getNamespaces())
      declarations.push(declarationForNamespace(this.tools, namespace, this.origin))

    return declarations
  }

  /**
   * Register every hierarchical namespace of the registry through the universal contract.
   * Returns the number registered. Re-registration replaces rather than accumulates, so a
   * reconnecting participant establishes its current state.
   */
  public register(target: CapabilityRegistry): number {
    let registered = 0

    for (const declaration of this.declarations()) {
      const problem = target.register(declaration, this.implementationFor(declaration))

      if (problem !== null) {
        this.refusedRegistrations += 1
        continue
      }

      this.registeredNamespaces.add(declaration.namespace)
      registered += 1
    }

    return registered
  }

  /**
   * Synchronize the hierarchy's current inventory against the target registry,
   * accounting for additions, removals and contract changes — not merely growth.
   *
   * Mission 11.8 completion: capability declarations are established independently
   * of the legacy chat lifecycle, and the inventory evolves through registry events.
   * One synchronization registers additions, retires removals and replaces changed
   * declarations, so the participant's registration states its current capabilities
   * in either direction. Re-registration replaces rather than accumulates, so a
   * reconnecting participant establishes its current state.
   */
  public sync(target: CapabilityRegistry): CapabilityInventorySync
  {
    const current = new Map<string, CapabilityDeclaration>()
    for (const declaration of this.declarations())
      current.set(declaration.namespace, declaration)

    const registered = new Map<string, CapabilityDeclaration>()
    for (const entry of target.catalog())
      registered.set(entry.namespace, entry)

    const added: string[] = []
    const removed: string[] = []
    const changed: string[] = []

    // Removals: namespaces this bridge registered that no longer exist in the hierarchy.
    // A stale capability is retired, never left answerable.
    for (const namespace of [...this.registeredNamespaces])
    {
      if (!current.has(namespace))
      {
        target.unregister(namespace)
        this.registeredNamespaces.delete(namespace)
        removed.push(namespace)
      }
    }

    for (const declaration of current.values())
    {
      const existing = registered.get(declaration.namespace)

      if (existing === undefined)
      {
        const problem = target.register(declaration, this.implementationFor(declaration))
        if (problem === null)
        {
          this.registeredNamespaces.add(declaration.namespace)
          added.push(declaration.namespace)
        }
        else this.refusedRegistrations += 1
        continue
      }

      if (JSON.stringify(existing) !== JSON.stringify(declaration))
      {
        const problem = target.register(declaration, this.implementationFor(declaration))
        if (problem === null)
        {
          this.registeredNamespaces.add(declaration.namespace)
          changed.push(declaration.namespace)
        }
        else this.refusedRegistrations += 1
      }
      else this.registeredNamespaces.add(declaration.namespace)
    }

    return { added, removed, changed }
  }

  /** Subscribe to the underlying hierarchy's authoritative inventory changes, so
   *  event-driven consumers re-register when the inventory changes rather than
   *  polling it on an interval. */
  public subscribeInventoryChange(listener: (change: MoriartyInventoryChange) => void): () => void
  {
    return this.tools.onChange(listener)
  }

  /** Retire the namespaces this bridge registered. Idempotent. */
  public retire(target: CapabilityRegistry): number {
    let retired = 0

    for (const namespace of this.registeredNamespaces)
      if (target.unregister(namespace)) retired += 1

    this.registeredNamespaces.clear()

    return retired
  }

  public capabilityCount(): number {
    return this.registeredNamespaces.size
  }

  public refusedRegistrationCount(): number {
    return this.refusedRegistrations
  }

  private implementationFor(declaration: CapabilityDeclaration): CapabilityImplementation {
    return {
      declaration: () => declaration,
      // One generic dispatch serves every operation of the namespace. The invocation is
      // awaited, so existing asynchronous capabilities keep their own progression.
      invoke: async (request: InvocationRequest): Promise<InvocationOutcome> =>
        this.dispatch(declaration, request)
    }
  }

  /** Translate one canonical logical invocation into the registry's own invocation. */
  private async dispatch(declaration: CapabilityDeclaration, request: InvocationRequest): Promise<InvocationOutcome> {
    // Week52 Assignment 3 capability safety: the gate is consulted before any
    // dispatch. A refused invocation is never executed, and the refusal states
    // that nothing ran. The gate never sees a legacy chat invocation: it is
    // consulted only for invocations that arrived over the protocol, so the
    // existing tool behavior is unchanged.
    const refusal = this.authorizationGate?.(request)
    // An absent gate allows the invocation: undefined is not a refusal, and
    // only an actual structured refusal stops the dispatch before execution.
    if (refusal !== null && refusal !== undefined)
      return { succeeded: false, resultType: "", result: null, error: refusal }

    const segments = request.operation.split(".")

    const namespace = segments[0] ?? ""
    const method = segments[segments.length - 1] ?? ""
    const resourceSegments = segments.slice(1, segments.length - 1)

    const supplied: Record<string, unknown> = { ...request.arguments }

    // A receiver discriminates a resource instance, so its selector parameter carries it.
    const resource = resourceSegments.length > 0
      ? declaration.resources.find((entry) => entry.name === resourceSegments[resourceSegments.length - 1])
      : undefined

    if (request.receiver.length > 0 && resource?.selectorParameter)
      supplied[resource.selectorParameter] = request.receiver

    const invocation: MoriartyInvocation = {
      expression: request.operation,
      namespace,
      method,
      arguments: supplied,
      address: [namespace, ...resourceSegments]
    }

    try {
      return translateToolResult(await this.tools.invoke(invocation))
    } catch (error) {
      // A thrown capability error is reported as a structured failure. Nothing is invented
      // about whether the operation ran.
      return {
        succeeded: false,
        resultType: "",
        result: null,
        error: translateToolFailure(error)
      }
    }
  }
}