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
  type ProtocolFailure,
  noFailure
} from "./frame"
import type {
  CapabilityDeclaration,
  Message,
  OperationDeclaration,
  ParameterDeclaration
} from "./messages"

export interface InvocationRequest {
  /** Dotted hierarchical address, e.g. "demo.echo" or "demo.session.read". */
  operation: string

  /** Receiver discriminator for a receiver-dependent operation. */
  receiver: string

  arguments: Record<string, unknown>
}

export interface InvocationOutcome {
  succeeded: boolean
  resultType: string
  result: unknown

  /** Structured failure. States whether the operation was actually executed. */
  error?: ProtocolFailure
}

/**
 * An ordinary capability implementation. It performs bounded work and returns; it never
 * blocks and never touches a transport.
 */
export interface CapabilityImplementation {
  declaration(): CapabilityDeclaration
  invoke(request: InvocationRequest): InvocationOutcome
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

  /** Invoke a registered capability directly. No transmission and no serialization. */
  public invoke(request: InvocationRequest, outcome: InvocationOutcome): ProtocolFailure | null {
    const resolved = this.resolve(request.operation)

    if (resolved === null)
      return failure("UNKNOWN_OPERATION", `no capability provides ${request.operation}`, false)

    const argumentProblem = validateArguments(resolved.declared, request.arguments)
    if (argumentProblem !== null) return argumentProblem

    // A receiver-dependent operation cannot be invoked without its receiver.
    if (resolved.declared.receiverDependent && request.receiver.length === 0)
      return failure("INVALID_ARGUMENT", `operation ${request.operation} requires a receiver`, true)

    const invocation = resolved.implementation.invoke(request)

    outcome.succeeded = invocation.succeeded
    outcome.resultType = invocation.resultType
    outcome.result = invocation.result
    outcome.error = invocation.error

    return invocation.succeeded ? null : (invocation.error ?? failure("INTERNAL", "the invocation failed", false))
  }

  /** Build a registration message declaring this registry's capabilities. */
  public registrationMessage(participant: string): Message {
    return {
      kind: "register",
      participant,
      declarations: this.catalog()
    }
  }
}