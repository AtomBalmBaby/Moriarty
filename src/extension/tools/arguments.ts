/**
 * Native tool arguments as the model sent them, read at one shared boundary.
 *
 * A JSON boolean stays a boolean, a number stays a number, an array or an
 * object keeps its shape. Nothing between a provider's tool call and a handler
 * turns a value into text, drops a field or invents one: `false`, `0`, `""`,
 * an explicit `null` and "not sent at all" all stay distinguishable, and a call
 * whose arguments cannot be read is refused rather than guessed.
 *
 * The one documented legacy accommodation is the text call syntax and the
 * providers that hand arguments as a JSON string: a model writing
 * `read_file(path="a.ts", start_line=10)` sends its values as text, so a
 * handler still accepts the textual spelling of a number, a flag or an array.
 * That is explicit parsing of what was written, never `Boolean(value)`, and it
 * never changes a value that arrived with its own type.
 */

/** A call's arguments: JSON values with their JSON types. */
export type ToolArguments = Record<string, unknown>

/** Why a call was refused. `invalid_range` is kept for coordinates, because existing consumers read that code. */
export type ToolErrorCode =
  | "missing_target"
  | "invalid_hash"
  | "hash_not_found"
  | "ambiguous_hash"
  | "hash_unproven"
  | "hash_mismatch"
  | "stale_hash"
  | "permission_denied"
  | "invalid_argument_type"
  | "malformed_arguments"
  | "missing_argument"
  | "invalid_range"
  | "overlapping_edits"
  | "document_unavailable"
  | "application_failed"
  | "save_failed"

/** A refused call, said so the model can act on it: nothing ran, what was wrong, what to send. */
export interface ToolErrorDetail {
  code: ToolErrorCode
  message: string
  /** Always false here: a refused call never claims it executed. */
  executed: false
  /** The fingerprint the file has now, when a mismatch is what the model must act on. */
  current_hash?: string
  /** The argument the call was missing or sent with the wrong type. */
  required_argument?: string
  /** Paths the caller is allowed to be told about, when more than one answers. */
  candidates?: string[]
  /** The smallest step that would make the same call work. */
  recovery?: string
  /** Current authoritative text after a stale or mismatched source snapshot. */
  current_text?: string
  /** Number of source lines in the authoritative snapshot. */
  total_lines?: number
}

export const argumentFailure = (
  code: ToolErrorCode,
  message: string,
  extra: { required_argument?: string; candidates?: string[]; recovery?: string; current_text?: string; total_lines?: number } = {}
): ToolErrorDetail => ({ code, message, executed: false, ...extra })

/** A tool's contract said one thing and the call brought another. */
export class ToolArgumentError extends Error {
  constructor(public readonly detail: ToolErrorDetail) {
    super(detail.message)
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** What a JSON value is, as it reads in a message. */
export const jsonType = (value: unknown): string => {
  if (value === null) return "null"
  if (Array.isArray(value)) return "an array"
  if (isPlainObject(value)) return "an object"
  return typeof value
}

/** A value as the model wrote it, for a message: text as text, anything else as its JSON. */
export const describeValue = (value: unknown): string => {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** Whether the call sent this field at all; an explicit null is not the same as an absent one. */
export const argumentWasSent = (args: ToolArguments, name: string): boolean =>
  Object.prototype.hasOwnProperty.call(args, name)

/** The arguments as one object of values, or why they are not one. */
export const argumentObject = (args: unknown, tool: string): ToolArguments => {
  if (isPlainObject(args)) return args
  if (typeof args === "string") {
    try {
      const parsed: unknown = JSON.parse(args)
      if (isPlainObject(parsed)) return parsed
    } catch {
      // A string that is not JSON is not a set of arguments.
    }
  }
  throw new ToolArgumentError(
    argumentFailure("malformed_arguments", `${tool}: arguments must be one JSON object of values; nothing was run.`, {
      recovery: "Send the arguments as a JSON object of values and call again."
    })
  )
}

/**
 * Text where the contract says text. An absent field is undefined, so the tool
 * keeps its own "needs a path" message; a value of another type is refused,
 * never stringified into something the handler might act on.
 */
export const textArgument = (subject: string, name: string, args: ToolArguments): string | undefined => {
  const value = args[name]
  if (!argumentWasSent(args, name)) return undefined
  if (value === null) {
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be text, not null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON string.`
      })
    )
  }
  if (typeof value !== "string") {
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be text, not ${jsonType(value)}.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON string.`
      })
    )
  }
  return value
}

/** A true/false argument. A real boolean is used as it is; the textual spelling is read as text, not cast. */
export const flagArgument = (subject: string, name: string, args: ToolArguments): boolean => {
  const value = args[name]
  if (typeof value === "boolean") return value
  if (!argumentWasSent(args, name)) return false
  if (value === null) {
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be true or false, got null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON boolean.`
      })
    )
  }
  if (typeof value === "string") {
    const text = value.trim().toLowerCase()
    if (text === "") return false
    if (text === "true") return true
    if (text === "false") return false
  }
  throw new ToolArgumentError(
    argumentFailure("invalid_argument_type", `${subject}: ${name} must be true or false, got "${describeValue(value)}".`, {
      required_argument: name,
      recovery: `Send ${name} as a JSON boolean.`
    })
  )
}

/**
 * A number as the tool's contract declares it: the JSON number, or its text
 * spelling. Range stays the tool's own decision; only the type is decided here,
 * and a value that cannot be read as a number is refused rather than turned
 * into text by a blanket conversion.
 */
export const numberArgument = (subject: string, name: string, args: ToolArguments): number | undefined => {
  const value = args[name]
  if (!argumentWasSent(args, name)) return undefined
  if (value === null) {
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON number, not null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON number.`
      })
    )
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ToolArgumentError(argumentFailure("invalid_argument_type", `${subject}: ${name} must be a finite JSON number.`, { required_argument: name }))
    return value
  }
  if (typeof value === "string") {
    const text = value.trim()
    if (text === "") return undefined
    const number = Number(text)
    if (!Number.isFinite(number)) {
      throw new ToolArgumentError(argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON number, got "${text}".`, { required_argument: name }))
    }
    return number
  }
  throw new ToolArgumentError(
    argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON number, not ${jsonType(value)}.`, {
      required_argument: name,
      recovery: `Send ${name} as a JSON number.`
    })
  )
}

/**
 * A whole positive number: the JSON number as it came, or the text spelling of
 * one (the text call syntax can only write text). Blank text is absent; anything
 * that is not a whole positive number is refused rather than guessed.
 */
export const positiveNumberArgument = (
  subject: string,
  name: string,
  args: ToolArguments,
  phrasing = "a whole number from 1"
): number | undefined => {
  const value = args[name]
  if (!argumentWasSent(args, name)) return undefined
  if (value === null) {
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON integer, not null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON integer.`
      })
    )
  }
  let number: number
  if (typeof value === "number") number = value
  else if (typeof value === "string") {
    const text = value.trim()
    if (text === "") return undefined
    number = /^\d+(\.0+)?$/.test(text) ? Number(text) : 0
  } else {
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON number, not ${jsonType(value)}.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON integer.`
      })
    )
  }
  if (!Number.isInteger(number) || number < 1) {
    throw new ToolArgumentError(
      argumentFailure("invalid_range", `${subject}: ${name} must be ${phrasing}, got "${describeValue(value)}".`, {
        required_argument: name,
        recovery: `Send ${name} as ${phrasing}.`
      })
    )
  }
  return number
}

/** An array or object the tool will use as a structure. A JSON string is read as JSON; nothing is flattened into text. */
export const structureArgument = (subject: string, name: string, args: ToolArguments): unknown[] | Record<string, unknown> | undefined => {
  const value = args[name]
  if (!argumentWasSent(args, name)) return undefined
  if (value === null) {
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON array or object, not null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON array or object.`
      })
    )
  }
  if (Array.isArray(value) || isPlainObject(value)) return value
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value)
      if (Array.isArray(parsed) || isPlainObject(parsed)) return parsed
    } catch {
      // Not JSON: falls through to the refusal below.
    }
  }
  throw new ToolArgumentError(
    argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON array or object, not ${jsonType(value)}.`, {
      required_argument: name,
      recovery: `Send ${name} as a JSON array or object.`
    })
  )
}

/** The values of one call, read the way its contract says, with the tool's name for each message. */
export interface ArgumentReader {
  text(name: string, subject?: string): string | undefined
  flag(name: string, subject?: string): boolean
  line(name: string, subject?: string, phrasing?: string): number | undefined
  number(name: string, subject?: string): number | undefined
  structure(name: string, subject?: string): unknown[] | Record<string, unknown> | undefined
  /** The value exactly as it came, for a tool that reads it whole. */
  raw(name: string): unknown
  sent(name: string): boolean
}

export const argumentReader = (tool: string, args: ToolArguments): ArgumentReader => ({
  text: (name, subject = tool) => textArgument(subject, name, args),
  flag: (name, subject = tool) => flagArgument(subject, name, args),
  line: (name, subject = tool, phrasing) => positiveNumberArgument(subject, name, args, phrasing),
  number: (name, subject = tool) => numberArgument(subject, name, args),
  structure: (name, subject = tool) => structureArgument(subject, name, args),
  raw: (name) => args[name],
  sent: (name) => argumentWasSent(args, name)
})

/** A value that is not what the tool's own schema says it is. */
export const declaredTypeOf = (type: string | undefined): "string" | "integer" | "boolean" | "array" | "object" => {
  switch (type) {
    case "integer":
      return "integer"
    case "boolean":
      return "boolean"
    case "array":
      return "array"
    case "object":
      return "object"
    default:
      return "string"
  }
}

type ArgumentJsonSchema = Record<string, unknown>

const schemaType = (schema: ArgumentJsonSchema | undefined): string | undefined =>
  typeof schema?.type === "string" ? schema.type : undefined

const invalidSchemaArgument = (
  tool: string,
  name: string,
  expected: string,
  value: unknown,
  detail?: string
): never => {
  throw new ToolArgumentError(
    argumentFailure(
      "invalid_argument_type",
      `${tool}: ${name} must be ${expected}, got ${jsonType(value)}${detail ? `: ${detail}` : "."}`,
      {
        required_argument: name,
        recovery: `Send ${name} as a JSON ${expected}.`
      }
    )
  )
}

const validateArgumentSchema = (
  tool: string,
  name: string,
  value: unknown,
  schema: ArgumentJsonSchema
): void => {
  const type = schemaType(schema)
  if (type === "string") {
    if (typeof value !== "string") invalidSchemaArgument(tool, name, "text", value)
    const textValue = value as string
    if (typeof schema.minLength === "number" && textValue.length < schema.minLength) {
      invalidSchemaArgument(tool, name, "a non-empty string", value)
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(textValue)) invalidSchemaArgument(tool, name, `text matching ${schema.pattern}`, value)
      } catch {
        invalidSchemaArgument(tool, name, "text matching the declared pattern", value)
      }
    }
  } else if (type === "integer" || type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      invalidSchemaArgument(tool, name, type === "integer" ? "an integer" : "a number", value)
    }
    const numberValue = value as number
    if (type === "integer" && !Number.isSafeInteger(numberValue)) {
      invalidSchemaArgument(tool, name, "an integer", value)
    }
    if (typeof schema.minimum === "number" && numberValue < schema.minimum) {
      invalidSchemaArgument(tool, name, `a value at least ${schema.minimum}`, value)
    }
    if (typeof schema.maximum === "number" && numberValue > schema.maximum) {
      invalidSchemaArgument(tool, name, `a value at most ${schema.maximum}`, value)
    }
  } else if (type === "boolean") {
    if (typeof value !== "boolean") invalidSchemaArgument(tool, name, "true or false", value)
  } else if (type === "array") {
    if (!Array.isArray(value)) invalidSchemaArgument(tool, name, "an array", value)
    const arrayValue = value as unknown[]
    if (typeof schema.minItems === "number" && arrayValue.length < schema.minItems) {
      invalidSchemaArgument(tool, name, `an array with at least ${schema.minItems} items`, value)
    }
    if (isPlainObject(schema.items)) {
      arrayValue.forEach((item, index) =>
        validateArgumentSchema(tool, `${name}[${index}]`, item, schema.items as ArgumentJsonSchema)
      )
    }
  } else if (type === "object") {
    if (!isPlainObject(value)) invalidSchemaArgument(tool, name, "an object", value)
    const objectValue = value as Record<string, unknown>
    if (Array.isArray(schema.required)) {
      for (const required of schema.required) {
        if (typeof required === "string" && !argumentWasSent(objectValue, required)) {
          throw new ToolArgumentError(
            argumentFailure("missing_argument", `${tool}: ${name}.${required} is required.`, {
              required_argument: `${name}.${required}`,
              recovery: `Send ${name}.${required} as part of the JSON object.`
            })
          )
        }
      }
    }
    if (isPlainObject(schema.properties)) {
      for (const [property, propertySchema] of Object.entries(schema.properties)) {
        if (argumentWasSent(objectValue, property) && isPlainObject(propertySchema)) {
          validateArgumentSchema(tool, `${name}.${property}`, objectValue[property], propertySchema)
        }
      }
      if (schema.additionalProperties === false) {
        const propertyDefinitions = schema.properties as Record<string, unknown>
        const unexpected = Object.keys(objectValue).find((property) => !Object.prototype.hasOwnProperty.call(propertyDefinitions, property))
        if (unexpected) invalidSchemaArgument(tool, `${name}.${unexpected}`, "a declared object property", objectValue[unexpected])
      }
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => Object.is(candidate, value))) {
    invalidSchemaArgument(tool, name, `one of ${schema.enum.map(describeValue).join(", ")}`, value)
  }
}

/**
 * Shared provider-bound argument normalization.
 *
 * Only strings whose declared schema is array or object are candidates for
 * JSON decoding. Declared string arguments, including source code, are never
 * parsed or rewritten. Array/object contents are then checked against the
 * provider-bound JSON schema.
 */
export const normalizeDeclaredArguments = (
  tool: string,
  parameters: readonly { name: string; type?: string; optional?: boolean; schema?: ArgumentJsonSchema }[],
  args: ToolArguments,
  schema?: ArgumentJsonSchema
): ToolArguments => {
  const result = { ...args }
  const topSchema = schema ?? {}
  const properties = isPlainObject(topSchema.properties)
    ? topSchema.properties as Record<string, ArgumentJsonSchema>
    : {}
  const required = new Set(Array.isArray(topSchema.required)
    ? topSchema.required.filter((name): name is string => typeof name === "string")
    : [])

  for (const parameter of parameters) {
    const propertySchema = properties[parameter.name]
    if (!argumentWasSent(result, parameter.name)) {
      const declared = propertySchema ?? parameter.schema ?? { type: parameter.type ?? "string" }
      const type = schemaType(declared) ?? parameter.type ?? "string"
      if (
        (type === "array" || type === "object") &&
        (!parameter.optional || required.has(parameter.name))
      ) {
        throw new ToolArgumentError(
          argumentFailure("missing_argument", `${tool}: missing required argument ${parameter.name}.`, {
            required_argument: parameter.name,
            recovery: `Send ${parameter.name} in the arguments object.`
          })
        )
      }
      continue
    }

    const declared = propertySchema ?? parameter.schema ?? { type: parameter.type ?? "string" }
    const type = schemaType(declared) ?? parameter.type ?? "string"
    const value = result[parameter.name]

    if (typeof value === "string" && (type === "integer" || type === "number")) {
      const text = value.trim()
      const number = text === "" ? NaN : Number(text)
      if (Number.isFinite(number)) {
        validateArgumentSchema(tool, parameter.name, number, declared)
        result[parameter.name] = number
        continue
      }
    }
    if (typeof value === "string" && type === "boolean") {
      const text = value.trim().toLowerCase()
      if (text === "true" || text === "false") {
        const boolean = text === "true"
        validateArgumentSchema(tool, parameter.name, boolean, declared)
        result[parameter.name] = boolean
        continue
      }
    }
    if (typeof value === "string" && (type === "array" || type === "object")) {
      let decoded: unknown
      try {
        decoded = JSON.parse(value)
      } catch (error) {
        throw new ToolArgumentError(
          argumentFailure(
            "malformed_arguments",
            `${tool}: ${parameter.name} is a JSON-encoded ${type} but could not be parsed${error instanceof Error ? `: ${error.message}` : "."}`,
            {
              required_argument: parameter.name,
              recovery: `Send ${parameter.name} as a JSON ${type}, not surrounding text.`
            }
          )
        )
      }
      validateArgumentSchema(tool, parameter.name, decoded, declared)
      result[parameter.name] = decoded
      continue
    }

    validateArgumentSchema(tool, parameter.name, value, declared)
  }
  return result
}

/**
 * Each argument the tool advertises, checked against what it advertises: a type
 * that does not match is refused before the handler runs, and nothing the call
 * sent is dropped on the way. Fields the tool does not advertise are left for
 * the handler, which has accepted them since they were added.
 */
export const checkDeclaredArguments = (tool: string, parameters: { name: string; optional?: boolean; type?: string }[], args: ToolArguments): void => {
  for (const parameter of parameters) {
    if (!argumentWasSent(args, parameter.name)) continue
    const value = args[parameter.name]
    const declared = declaredTypeOf(parameter.type)
    let reads: boolean
    if (value === null) reads = false
    else reads =
      declared === "integer"
        ? (typeof value === "number" && Number.isSafeInteger(value)) || typeof value === "string"
        : declared === "boolean"
          ? typeof value === "boolean" || typeof value === "string"
          : declared === "array"
              ? Array.isArray(value) || typeof value === "string"
            : declared === "object"
              ? isPlainObject(value) || typeof value === "string"
              : typeof value === "string"
    if (reads) continue
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${tool}: ${parameter.name} must be ${declared}, not ${jsonType(value)}.`, {
        required_argument: parameter.name,
        recovery: `Send ${parameter.name} as a JSON ${declared}${parameter.optional ? ", or leave it out" : ""}.`
      })
    )
  }
}

/** A tool's error with the fields the model needs: what ran, what is needed, what to do next. */
export const structuredErrorResult = (detail: ToolErrorDetail, name: string): { output: string; summary: string; failed: true; error: ToolErrorDetail } => ({
  output: JSON.stringify({ ok: false, error: detail }),
  summary: `${name} failed · ${detail.message}`,
  failed: true,
  error: detail
})


/**
 * The arguments as text for a step, a log or an export. Text stays as the
 * model wrote it; anything else is shown as its JSON, so a boolean does not
 * become the word for it.
 */
export const displayArguments = (args: ToolArguments): Record<string, string> =>
  Object.fromEntries(Object.entries(args).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]))
