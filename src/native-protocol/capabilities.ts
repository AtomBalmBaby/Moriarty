/**
 * Capability registration, discovery and invocation on the TypeScript side.
 *
 * One registration is sufficient for every supported invocation interface. A declaration
 * carries the semantics a model-facing adapter needs, and the same logical invocation
 * infrastructure serves every operation here. Capability implementations remain unaware
 * of which invocation language originated a request.
 *
 * Argument validation is defined once against the declaration, so it is not duplicated
 * per invocation language. This registry is independent of the chat webview and of any
 * individual IDE capability, and is reusable by the existing extension integrations.
 */

import {
  EXACT_INTEGER_LIMIT,
  type ProtocolFailure
} from "./frame"
import type {
  CapabilityDeclaration,
  Message,
  OperationDeclaration,
  ParameterDeclaration,
  StreamPhase
} from "./messages"

/**
 * Incremental publication for one invocation, provided by the serving connection. A
 * capability emits through it and never touches a transport, a codec or a socket, so the
 * same capability serves a local invocation and a remotely originated one identically.
 */
export interface InvocationEmitter {
  emit(streamId: string, topic: string, phase: StreamPhase, content: unknown): void

  /**
   * Settle one invocation whose correlation identity this participant claimed. Callable
   * once an outcome is actually known; it never blocks and never calls a consumer
   * synchronously.
   */
  settle(correlationId: string, outcome: InvocationOutcome): void
}

/**
 * Cancellation for one invocation, provided by the serving connection.
 *
 * A cancellation request does not establish that the execution stopped, so the signal is
 * a request only: an implementation that observes it reports the outcome its execution
 * actually produced. It is scoped to one invocation, so cancelling one never reaches
 * another.
 */
export interface InvocationCancellation {
  /** Aborted when cancellation is requested for this invocation only. */
  signal: AbortSignal

  /** Whether cancellation was already requested before this invocation was dispatched. */
  requested: boolean
}

/** Whether cancellation is already requested for this invocation. */
export const cancellationRequested = (cancellation: InvocationCancellation | undefined): boolean =>
  cancellation !== undefined && cancellation.requested

/**
 * The canonical logical invocation representation. It is independent of the syntax through
 * which a model requests it: an adapter translates a model-facing expression into this, and
 * an implementation receives only this.
 */
export interface InvocationRequest {
  /** Dotted hierarchical address, e.g. "demo.echo" or "demo.session.read".
   */
  operation: string

  /** Receiver discriminator for a receiver-dependent operation.
   */
  receiver: string

  arguments: Record<string, unknown>

  /**
   * The correlation identity of this invocation, allocated by the serving participant.
   * An implementation that settles later answers the request that produced it, so
   * correlation is never recovered from presentation text.
   */
  id: string

  /** Provided when incremental information is expected. Absent when there is none. */
  emitter?: InvocationEmitter

  /**
   * Cancellation for this invocation, when the serving connection provides one. An
   * implementation that performs cancellable work receives it here rather than through
   * any transport-specific channel, so the same capability serves a local invocation and
   * a remotely originated one identically. Absent when no cancellation exists.
   */
  cancellation?: InvocationCancellation

}

export interface InvocationOutcome {
  succeeded: boolean
  resultType: string
  result: unknown

  /** Structured failure. States whether the operation was actually executed.
   */
  error?: ProtocolFailure

  /**
   * True when the implementation will settle this invocation later. An implementation may
   * return an outcome directly or a promise for it; either way the terminal response is
   * correlated to the identity that produced it. Existing asynchronous capabilities are
   * preserved this way rather than blocked inside a dispatch opportunity.
   */
  deferred?: boolean
}

/**
 * An ordinary capability implementation. It performs bounded work and returns; it never
 * blocks and never touches a transport. An implementation whose work is asynchronous
 * returns a promise for its outcome, and the serving connection settles the correlated
 * response when that promise settles.
 */
export interface CapabilityImplementation {
  declaration(): CapabilityDeclaration
  invoke(request: InvocationRequest): InvocationOutcome | Promise<InvocationOutcome>
}

/** The acceptance of one invocation together with whatever it produced. */
export interface InvocationResult {
  /** A refusal, or null when the invocation was accepted. */
  failure: ProtocolFailure | null
  outcome: InvocationOutcome
}


const failure = (code: ProtocolFailure["code"], message: string, retryable: boolean, executed = false): ProtocolFailure => ({
  code,
  message,
  retryable,
  executed
})

/** One parameter declaration checked against one argument value. */
export const validateParameter = (
  parameter: ParameterDeclaration,
  suppliedValues: Record<string, unknown>
): ProtocolFailure | null => {
  const supplied = suppliedValues[parameter.name]

  if (supplied === undefined || supplied === null) {
    if (parameter.required)
      return failure("INVALID_ARGUMENT", `missing required parameter: ${parameter.name}`, true)

    return null
  }

  switch (parameter.type) {
    case "string": {
      if (typeof supplied !== "string")
        return failure("INVALID_ARGUMENT", `parameter ${parameter.name} must be a string`, true)

      return null
    }

    case "integer": {
      if (typeof supplied !== "number" || !Number.isInteger(supplied))
        return failure("INVALID_ARGUMENT", `parameter ${parameter.name} must be an integer`, true)

      // A native 64-bit identifier must survive without precision loss, so a value
      // outside the exact range is refused rather than carried.
      if (Math.abs(supplied) > EXACT_INTEGER_LIMIT)
        return failure("INTEGER_PRECISION", `parameter ${parameter.name} exceeds the exactly representable integer range`, false)

      return null
    }

    case "boolean": {
      if (typeof supplied !== "boolean")
        return failure("INVALID_ARGUMENT", `parameter ${parameter.name} must be a boolean`, true)

      return null
    }

    case "number": {
      if (typeof supplied !== "number")
        return failure("INVALID_ARGUMENT", `parameter ${parameter.name} must be a number`, true)

      return null
    }

    case "array": {
      if (!Array.isArray(supplied))
        return failure("INVALID_ARGUMENT", `parameter ${parameter.name} must be an array`, true)

      return null
    }

    case "object": {
      if (typeof supplied !== "object" || supplied === null || Array.isArray(supplied))
        return failure("INVALID_ARGUMENT", `parameter ${parameter.name} must be an object`, true)

      return null
    }

    default: {
      // An unknown declared type is reported rather than accepted.
      return failure("INVALID_ARGUMENT", `parameter ${parameter.name} has an unsupported declared type: ${parameter.type}`, false)
    }
  }
}

/**
 * Shared argument validation, defined once against the declaration.
 */
export const validateArguments = (
  operation: OperationDeclaration,
  suppliedValues: Record<string, unknown>
): ProtocolFailure | null => {
  if (typeof suppliedValues !== "object" || suppliedValues === null || Array.isArray(suppliedValues))
    return failure("INVALID_ARGUMENT", "invocation arguments must be an object", true)

  for (const parameter of operation.parameters) {
    const problem = validateParameter(parameter, suppliedValues)
    if (problem !== null) return problem
  }

  // An unregistered argument is reported rather than silently ignored, so an invocation
  // language cannot smuggle an unmapped value into execution.
  const declared = new Set(operation.parameters.map((parameter) => parameter.name))

  for (const key of Object.keys(suppliedValues)) {
    if (!declared.has(key))
      return failure("INVALID_ARGUMENT", `unknown argument ${key} for ${operation.name}`, true)
  }

  return null
}

/** One resolved operation: its declaration and the implementation that provides it. */
interface ResolvedOperation
{
  declaration: CapabilityDeclaration
  implementation: CapabilityImplementation
  declared: OperationDeclaration
}

export class CapabilityRegistry {
  private readonly capabilities = new Map<string, CapabilityImplementation>()
  private readonly maximumCapabilities: number
  private refusedRegistrations = 0

  public constructor(maximumCapabilities: number = 1024) {
    this.maximumCapabilities = maximumCapabilities
  }

  /** Register a capability under one namespace. Bounded by the configured maximum. */
  public register(declaration: CapabilityDeclaration, implementation: CapabilityImplementation): ProtocolFailure | null {
    if (declaration.namespace.length === 0)
      return failure("INVALID_MESSAGE", "a capability requires a namespace", false)

    // Re-registration of the same namespace replaces the declaration and its
    // implementation, so a reconnecting participant establishes its current state rather
    // than accumulating duplicates.
    if (this.capabilities.has(declaration.namespace)) {
      this.capabilities.set(declaration.namespace, implementation)
      return null
    }

    if (this.capabilities.size >= this.maximumCapabilities) {
      this.refusedRegistrations += 1
      return failure("CAPACITY_EXHAUSTED", `the capability registration maximum of ${this.maximumCapabilities} is exhausted`, false)
    }

    this.capabilities.set(declaration.namespace, implementation)

    return null
  }

  public unregister(namespace: string): boolean {
    return this.capabilities.delete(namespace)
  }

  /** The complete catalog of declared capabilities. */
  public catalog(): CapabilityDeclaration[] {
    return [...this.capabilities.values()].map((entry) => entry.declaration())
  }

  public capabilityCount(): number {
    return this.capabilities.size
  }

  public refusedRegistrationCount(): number {
    return this.refusedRegistrations
  }

  public maximumCapabilitiesSize(): number {
    return this.maximumCapabilities
  }

  /**
   * Resolve one operation address to the implementation that provides it.
   *
   * The address is matched against the namespace and operation names rather than split on
   * the first dot, because a namespace may itself contain dots. This matches the native
   * resolution semantics exactly, so both implementations resolve the same address
   * identically. Resolution and implementation selection are one lookup, so neither can
   * disagree with the other.
   */
  private resolve(operation: string): ResolvedOperation | null {
    for (const implementation of this.capabilities.values()) {
      const declaration = implementation.declaration()

      for (const declared of declaration.operations) {
        if (`${declaration.namespace}.${declared.name}` === operation)
          return { declaration, implementation, declared }
      }

      // A hierarchical resource operation: "namespace.resource.operation".
      for (const resource of declaration.resources) {
        for (const declared of resource.operations) {
          if (`${declaration.namespace}.${resource.name}.${declared.name}` === operation)
            return { declaration, implementation, declared }
        }
      }
    }

    return null
  }

  public findOperation(operation: string): OperationDeclaration | null {
    return this.resolve(operation)?.declared ?? null
  }

  public hasOperation(operation: string): boolean {
    return this.resolve(operation) !== null
  }

  /**
   * Invoke a registered capability directly. No transmission and no serialization.
   *
   * Validation is defined once against the declaration, so a local capability, a
   * hierarchical resource operation and a remotely registered one are checked identically
   * regardless of the invocation language that produced them. An implementation may answer
   * immediately or return a promise for its outcome; both are settled through the same
   * correlated contract.
   */
  public async invoke(request: InvocationRequest): Promise<InvocationResult> {
    const resolved = this.resolve(request.operation)

    if (resolved === null)
      return { failure: failure("UNKNOWN_OPERATION", `no capability provides ${request.operation}`, false), outcome: { succeeded: false, resultType: "", result: null } }

    const argumentProblem = validateArguments(resolved.declared, request.arguments)
    if (argumentProblem !== null)
      return { failure: argumentProblem, outcome: { succeeded: false, resultType: "", result: null } }

    // A receiver-dependent operation cannot be invoked without its receiver.
    if (resolved.declared.receiverDependent && request.receiver.length === 0)
      return {
        failure: failure("INVALID_ARGUMENT", `operation ${request.operation} requires a receiver`, true),
        outcome: { succeeded: false, resultType: "", result: null }
      }

    const invocation = await resolved.implementation.invoke(request)

    const outcome: InvocationOutcome = {
      succeeded: invocation.succeeded,
      resultType: invocation.resultType,
      result: invocation.result,
      error: invocation.error,
      deferred: invocation.deferred === true
    }

    if (outcome.deferred)
      return { failure: null, outcome }

    return {
      failure: outcome.succeeded ? null : (outcome.error ?? failure("INTERNAL", "the invocation failed", false)),
      outcome
    }
  }

  /**
   * Build a registration message declaring this registry's capabilities.
   *
   * Mission 11.8: when a workspace root is supplied, the registration declares the
   * participant's scope against it. The engine resolves the declared workspace against
   * the established project registry; an unregistered or ambiguous identity is reported
   * explicitly and never implicitly associated with another project.
   *
   * Week52 Assignment 5 (D7): an optional correlation identity makes the registration
   * outcome observable, so a rejection is correlated to the announcement that produced it
   * and reports its actual reason instead of arriving unrecognized. Absent when the
   * caller allocates none, and absence stays absence.
   */
  public registrationMessage(participant: string, workspace?: string, id?: string): Message {
    return {
      kind: "register",
      participant,
      ...(id !== undefined && id.length > 0 ? { id } : {}),
      ...(workspace !== undefined && workspace.length > 0 ? { workspace } : {}),
      declarations: this.catalog()
    }
  }
}