/**
 * The logical message contract for the Moriarty universal communication protocol.
 *
 * One envelope, discriminated by kind. There is no distinct message type per subsystem:
 * registration, discovery, invocation, response, notification, streaming and cancellation
 * are all members of this one vocabulary. The contract is independent of JSON; JSON is
 * the initial encoding behind the codec functions in this module, and a future encoding
 * implements the same two functions without any consumer changing.
 *
 * Cross-language rules applied consistently with the native implementation:
 *
 *   Strings and Unicode   UTF-8 text, preserved exactly.
 *   Booleans              JSON true and false, never 0, 1 or an empty string.
 *   Null values           JSON null, explicitly distinguishable from an absent field.
 *   Numeric values        JSON numbers. An integer outside the exact-integer range is
 *                         refused with INTEGER_PRECISION rather than rounded, because
 *                         JSON.parse would already have lost it.
 *   Arrays and objects    order preserved.
 *   Identifiers           always strings on the wire, never numbers.
 *   Missing versus null   an absent field is absent; an explicitly null field is null.
 *                         The distinction is recorded, not inferred.
 *   Invalid or unsupported an unreadable payload is MALFORMED_MESSAGE and an acceptable
 *                         but unusable message is INVALID_MESSAGE. Neither is coerced.
 */

import { EXACT_INTEGER_LIMIT, type ProtocolFailure, noFailure } from "./frame"

export type MessageKind =
  | "hello"
  | "register"
  | "unregister"
  | "discover"
  | "catalog"
  | "invoke"
  | "result"
  | "notify"
  | "stream"
  | "cancel"

export type StreamPhase = "begin" | "chunk" | "end" | "fail"

export const TERMINAL_PHASES: readonly StreamPhase[] = ["end", "fail"]

export const isTerminalPhase = (phase: StreamPhase): boolean => TERMINAL_PHASES.includes(phase)

export type ParameterType = "string" | "integer" | "boolean" | "number" | "array" | "object"

export interface ParameterDeclaration {
  name: string
  type: ParameterType
  description: string
  required: boolean
  /** A registered default, present only when one is defined. */
  hasDefault?: boolean
  defaultValue?: unknown
  /** Receiver requirements where applicable. */
  requiresReceiver?: boolean
}

export interface OperationDeclaration {
  name: string
  description: string
  resultType: string
  parameters: ParameterDeclaration[]
  /** Whether this operation produces streamed information rather than one result. */
  streamed: boolean
  /** Whether the operation is receiver-dependent. */
  receiverDependent: boolean
}

export interface ResourceDeclaration {
  name: string
  description: string
  /** The parameter that discriminates a receiver instance. */
  selectorParameter: string
  operations: OperationDeclaration[]
}

export interface CapabilityDeclaration {
  /** Stable capability identity: the namespace. Hierarchical, not a flat name. */
  namespace: string
  description: string
  operations: OperationDeclaration[]
  /** Empty for a simple capability, so it need not implement resource semantics. */
  resources: ResourceDeclaration[]
  origin: string
  /**
   * Mission 11.8 capability precedence. True when this capability explicitly requires a
   * project-bound participant implementation rather than a native engine-wide
   * implementation. Registration and routing own the distinction; the model never
   * selects it. Omitted on the wire when false, so an existing declaration is unchanged.
   */
  participantRequired?: boolean
}

export interface Message {
  kind: MessageKind

  /** Correlation identity. Opaque string, unique within the sending participant's scope. */
  id?: string

  /** The originating participant. */
  participant?: string

  /**
   * The canonical workspace root this participant declares when it connects (Mission 11.8).
   * Carried by hello and register. Absent when the participant declares no workspace;
   * absence stays absence and is never inferred from anything else.
   */
  workspace?: string

  /** Dotted hierarchical operation address, e.g. "demo.echo" or "demo.session.read". */
  operation?: string

  /** Receiver discriminator for a receiver-dependent operation. */
  receiver?: string

  /** Whether a receiver was actually transmitted, so absent and null stay distinct. */
  hasReceiver?: boolean

  topic?: string
  streamId?: string
  phase?: StreamPhase

  /** Terminal response settlement. */
  hasSettlement?: boolean
  succeeded?: boolean

  resultType?: string

  error?: ProtocolFailure

  /** Variable content: invocation arguments, result data, notification data, chunks. */
  content?: unknown

  declarations?: CapabilityDeclaration[]
}

const KINDS: readonly MessageKind[] = [
  "hello",
  "register",
  "unregister",
  "discover",
  "catalog",
  "invoke",
  "result",
  "notify",
  "stream",
  "cancel"
]

const PHASES: readonly StreamPhase[] = ["begin", "chunk", "end", "fail"]

const isMessageKind = (value: unknown): value is MessageKind =>
  typeof value === "string" && (KINDS as readonly string[]).includes(value)

const isStreamPhase = (value: unknown): value is StreamPhase =>
  typeof value === "string" && (PHASES as readonly string[]).includes(value)

/**
 * Refuse any integer outside the exact-integer range anywhere in a value tree.
 *
 * This must be done on the raw payload text rather than on parsed values, because
 * JSON.parse has already rounded such a number before any validation could see it. The
 * scan tracks string state, so a digit inside a string is never mistaken for a number.
 */
export const scanForInexactIntegers = (payload: string): ProtocolFailure => {
  const failure = noFailure()

  let insideString = false
  let escaped = false

  let token = ""

  const consider = (): void => {
    if (token.length === 0) return

    // Only an integer literal is considered. A fractional or exponential form is not an
    // integer, so it is governed by the ordinary numeric rules.
    if (!/^[+-]?\d+$/.test(token)) {
      token = ""
      return
    }

    // Compare lexically first: a longer digit run cannot be inside the exact range.
    const digits = token.replace(/^[+-]/, "")

    if (digits.length > 16 || (digits.length === 16 && Number(digits) > EXACT_INTEGER_LIMIT)) {
      failure.code = "INTEGER_PRECISION"
      failure.message = `integer ${token} cannot be represented exactly by a JavaScript consumer`
      return
    }

    token = ""
  }

  for (const character of payload) {
    if (failure.code !== "NONE") return failure

    if (insideString) {
      if (escaped) {
        escaped = false
        continue
      }

      if (character === "\\") {
        escaped = true
        continue
      }

      if (character === "\"") insideString = false

      continue
    }

    if (character === "\"") {
      consider()
      insideString = true
      continue
    }

    if (character === "-" || character === "+" || (character >= "0" && character <= "9")) {
      token += character
      continue
    }

    consider()
  }

  consider()

  return failure
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value)

/** Whether an integer can be represented exactly by a JavaScript consumer. */
export const integerIsExactlyRepresentable = (value: number): boolean =>
  Number.isSafeInteger(value)

/**
 * Serialize one logical message as one compact payload.
 */
export const encodeMessage = (message: Message): { payload: string | null; failure: ProtocolFailure } => {
  const failure = noFailure()

  const envelope: Record<string, unknown> = { kind: message.kind }

  if (message.id !== undefined) envelope.id = message.id
  if (message.participant !== undefined) envelope.participant = message.participant
  if (message.workspace !== undefined) envelope.workspace = message.workspace
  if (message.operation !== undefined) envelope.operation = message.operation
  if (message.hasReceiver) envelope.receiver = message.receiver ?? null
  if (message.topic !== undefined) envelope.topic = message.topic
  if (message.streamId !== undefined) envelope.streamId = message.streamId

  if (message.kind === "stream" && message.phase !== undefined) envelope.phase = message.phase
  if (message.hasSettlement) envelope.ok = message.succeeded === true
  if (message.resultType !== undefined && message.resultType.length > 0) envelope.resultType = message.resultType

  if (message.error !== undefined) {
    envelope.error = {
      code: message.error.code,
      message: message.error.message,
      retryable: message.error.retryable,
      executed: message.error.executed
    }
  }

  if (message.declarations !== undefined && message.declarations.length > 0)
    envelope.declarations = message.declarations

  if (message.content !== undefined && message.content !== null) envelope.content = message.content

  return { payload: JSON.stringify(envelope), failure: noFailure() }
}

/**
 * Read one declaration array into the contract representation.
 *
 * Problems are reported into the supplied failure and an empty collection is returned, so
 * no caller has to discriminate a union and no successful result can be mistaken for a
 * failure. A union here would be actively dangerous: an array has no `code`, so testing it
 * for one reads every successful catalog as a failure.
 */
const readDeclarations = (value: unknown, failure: ProtocolFailure): CapabilityDeclaration[] => {
  if (!Array.isArray(value)) {
    failure.code = "MALFORMED_MESSAGE"
    failure.message = "capability declarations must be an array"
    return []
  }

  const declarations: CapabilityDeclaration[] = []

  for (const entry of value) {
    if (!isPlainObject(entry)) {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "a capability declaration must be an object"
      return []
    }

    if (typeof entry.namespace !== "string" || entry.namespace.length === 0) {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "a capability declaration requires a namespace"
      return []
    }

    const declaration: CapabilityDeclaration = {
      namespace: entry.namespace,
      description: typeof entry.description === "string" ? entry.description : "",
      origin: typeof entry.origin === "string" ? entry.origin : "",
      // Mission 11.8 precedence: explicit requirement for a project-bound participant.
      participantRequired: entry.participantRequired === true,
      operations: [],
      resources: []
    }

    // Both helpers report into the shared failure and return an empty collection on a
    // problem, so no caller has to discriminate a union and no failure can be mistaken
    // for a successful result.
    const readOperations = (source: unknown, receiverDependent: boolean): OperationDeclaration[] => {
      if (source === undefined) return []
      if (!Array.isArray(source)) {
        failure.code = "MALFORMED_MESSAGE"
        failure.message = "operations must be an array"
        return []
      }

      const operations: OperationDeclaration[] = []

      for (const operationEntry of source) {
        if (!isPlainObject(operationEntry) || typeof operationEntry.name !== "string") {
          failure.code = "MALFORMED_MESSAGE"
          failure.message = "an operation declaration requires a name"
          return []
        }

        const parameters: ParameterDeclaration[] = []

        if (Array.isArray(operationEntry.parameters)) {
          for (const parameterEntry of operationEntry.parameters) {
            if (!isPlainObject(parameterEntry) || typeof parameterEntry.name !== "string") {
              failure.code = "MALFORMED_MESSAGE"
              failure.message = "a parameter declaration requires a name"
              return []
            }

            const parameter: ParameterDeclaration = {
              name: parameterEntry.name,
              type: (typeof parameterEntry.type === "string" ? parameterEntry.type : "string") as ParameterType,
              description: typeof parameterEntry.description === "string" ? parameterEntry.description : "",
              required: parameterEntry.required !== false,
              requiresReceiver: parameterEntry.requiresReceiver === true
            }

            if ("default" in parameterEntry && parameterEntry.default !== null) {
              parameter.hasDefault = true
              parameter.defaultValue = parameterEntry.default
            }

            parameters.push(parameter)
          }
        }

        operations.push({
          name: operationEntry.name,
          description: typeof operationEntry.description === "string" ? operationEntry.description : "",
          resultType: typeof operationEntry.resultType === "string" ? operationEntry.resultType : "",
          parameters,
          streamed: operationEntry.streamed === true,
          receiverDependent: receiverDependent || operationEntry.receiverDependent === true
        })
      }

      return operations
    }

    const namespaceOperations = readOperations(entry.operations, false)
    if (failure.code !== "NONE") return []

    declaration.operations = namespaceOperations

    if (Array.isArray(entry.resources)) {
      for (const resourceEntry of entry.resources) {
        if (!isPlainObject(resourceEntry) || typeof resourceEntry.name !== "string") {
          failure.code = "MALFORMED_MESSAGE"
          failure.message = "a resource declaration requires a name"
          return []
        }

        const resourceOperations = readOperations(resourceEntry.operations, true)
        if (failure.code !== "NONE") return []

        declaration.resources.push({
          name: resourceEntry.name,
          description: typeof resourceEntry.description === "string" ? resourceEntry.description : "",
          selectorParameter: typeof resourceEntry.selectorParameter === "string" ? resourceEntry.selectorParameter : "",
          operations: resourceOperations
        })
      }
    }

    declarations.push(declaration)
  }

  return declarations
}

/**
 * Decode one payload into one logical message. Never produces a partially valid message
 * that a consumer could mistake for a usable one.
 */
export const decodeMessage = (payload: string): { message: Message | null; failure: ProtocolFailure } => {
  const failure = noFailure()

  // The integer bound is checked on the raw text before parsing, because parsing would
  // already have rounded an out-of-range integer.
  const precision = scanForInexactIntegers(payload)
  if (precision.code !== "NONE") return { message: null, failure: precision }

  let parsed: unknown

  try {
    parsed = JSON.parse(payload)
  } catch {
    failure.code = "MALFORMED_MESSAGE"
    failure.message = "payload is not valid JSON"
    return { message: null, failure }
  }

  if (!isPlainObject(parsed)) {
    failure.code = "MALFORMED_MESSAGE"
    failure.message = "a logical message must be a JSON object"
    return { message: null, failure }
  }

  if (!isMessageKind(parsed.kind)) {
    failure.code = "MALFORMED_MESSAGE"
    failure.message = `unknown message kind: ${String(parsed.kind)}`
    return { message: null, failure }
  }

  const message: Message = { kind: parsed.kind }

  if ("id" in parsed) {
    if (typeof parsed.id !== "string") {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "id must be a string"
      return { message: null, failure }
    }

    message.id = parsed.id
  }

  if ("participant" in parsed) {
    if (typeof parsed.participant !== "string") {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "participant must be a string"
      return { message: null, failure }
    }
    message.participant = parsed.participant
  }

  if ("workspace" in parsed) {
    if (typeof parsed.workspace !== "string") {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "workspace must be a string"
      return { message: null, failure }
    }

    message.workspace = parsed.workspace
  }

  if ("operation" in parsed) {
    if (typeof parsed.operation !== "string") {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "operation must be a string"
      return { message: null, failure }
    }

    message.operation = parsed.operation
  }

  // Absent versus explicitly null is recorded, not inferred.
  if ("receiver" in parsed) message.hasReceiver = true
  if (typeof parsed.receiver === "string") message.receiver = parsed.receiver

  if ("topic" in parsed && typeof parsed.topic === "string") message.topic = parsed.topic

  if ("streamId" in parsed && typeof parsed.streamId === "string") message.streamId = parsed.streamId

  if ("phase" in parsed) {
    if (parsed.phase === null) {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "phase cannot be explicitly null"
      return { message: null, failure }
    }

    if (!isStreamPhase(parsed.phase)) {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = `unknown stream phase: ${String(parsed.phase)}`
      return { message: null, failure }
    }

    message.phase = parsed.phase
  }

  if ("ok" in parsed) {
    if (typeof parsed.ok !== "boolean") {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "ok must be a boolean"
      return { message: null, failure }
    }

    message.hasSettlement = true
    message.succeeded = parsed.ok
  }

  if ("resultType" in parsed && typeof parsed.resultType === "string") message.resultType = parsed.resultType

  if ("error" in parsed) {
    if (!isPlainObject(parsed.error)) {
      failure.code = "MALFORMED_MESSAGE"
      failure.message = "error must be an object"
      return { message: null, failure }
    }

    message.error = {
      code: (typeof parsed.error.code === "string" ? parsed.error.code : "INTERNAL") as ProtocolFailure["code"],
      message: typeof parsed.error.message === "string" ? parsed.error.message : "",
      retryable: parsed.error.retryable === true,
      executed: parsed.error.executed === true
    }
  }

  if ("declarations" in parsed && parsed.declarations !== null) {
    const declarations = readDeclarations(parsed.declarations, failure)

    if (failure.code !== "NONE")
      return { message: null, failure }

    message.declarations = declarations
    message.declarations = declarations as CapabilityDeclaration[]
  }

  if ("content" in parsed) message.content = parsed.content

  return { message, failure: noFailure() }
}

/**
 * Validate one logical message independently of any encoding, so argument checking and
 * authorization are shared rather than duplicated per invocation language.
 */
export const validateMessage = (message: Message): ProtocolFailure => {
  const failure = noFailure()

  const reject = (code: ProtocolFailure["code"], text: string): ProtocolFailure => ({
    code,
    message: text,
    retryable: false,
    executed: false
  })

  switch (message.kind) {
    case "hello": {
      if (!message.participant || message.participant.length === 0)
        return reject("INVALID_MESSAGE", "hello requires a participant identity")

      return noFailure()
    }

    case "register": {
      if (!message.participant || message.participant.length === 0)
        return reject("INVALID_MESSAGE", "register requires a participant identity")

      if (!message.declarations || message.declarations.length === 0)
        return reject("INVALID_MESSAGE", "register requires at least one capability declaration")

      return noFailure()
    }

    case "unregister": {
      if (!message.participant || message.participant.length === 0)
        return reject("INVALID_MESSAGE", "unregister requires a participant identity")

      return noFailure()
    }

    case "discover":
    case "catalog": {
      if (!message.id || message.id.length === 0)
        return reject("INVALID_MESSAGE", "discover and catalog require a correlation identity")

      return noFailure()
    }

    case "invoke": {
      if (!message.id || message.id.length === 0)
        return reject("INVALID_MESSAGE", "invoke requires a correlation identity")

      if (!message.operation || message.operation.length === 0)
        return reject("INVALID_MESSAGE", "invoke requires an operation address")

      return noFailure()
    }

    case "result": {
      if (!message.id || message.id.length === 0)
        return reject("INVALID_MESSAGE", "result requires the correlation identity it responds to")

      if (!message.hasSettlement)
        return reject("INVALID_MESSAGE", "result must state its settlement")

      return noFailure()
    }

    case "notify": {
      // A notification is not an invocation. It creates no reply obligation, so it
      // carries no correlation identity.
      if (!message.topic || message.topic.length === 0)
        return reject("INVALID_MESSAGE", "notify requires a topic")

      return noFailure()
    }

    case "stream": {
      if (!message.streamId || message.streamId.length === 0)
        return reject("INVALID_MESSAGE", "stream requires a stream identity")

      if (!message.phase)
        return reject("INVALID_MESSAGE", "stream requires a phase")

      return noFailure()
    }

    case "cancel": {
      // A cancellation request names either an outstanding request or a stream. It does
      // not establish that cancellation succeeded.
      if ((!message.id || message.id.length === 0) && (!message.streamId || message.streamId.length === 0))
        return reject("INVALID_MESSAGE", "cancel requires a correlation identity or a stream identity")

      return noFailure()
    }

    default: {
      return reject("MALFORMED_MESSAGE", "the message kind is not usable")
    }
  }
}