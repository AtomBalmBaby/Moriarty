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

export type ToolArgumentNormalizer = (args: ToolArguments) => ToolArguments

const toolArgumentNormalizers = new Map<string, ToolArgumentNormalizer>()

/** Register tool-specific structural normalization at the shared argument boundary. */
export const registerToolArgumentNormalizer = (tool: string, normalizer: ToolArgumentNormalizer): void => 
{
  toolArgumentNormalizers.set(tool, normalizer)
}

/** Run registered structural normalization without changing scalar or replacement content. */
export const normalizeToolArguments = (tool: string, args: ToolArguments): ToolArguments =>
  toolArgumentNormalizers.get(tool)?.(args) ?? args

/** Why a call was refused. `invalid_range` is kept for coordinates, because existing consumers read that code. */
export type ToolErrorCode =
  | "missing_target"
  | "invalid_hash"
  | "hash_not_found"
  | "ambiguous_hash"
  | "hash_unproven"
  | "hash_mismatch"
  | "stale_hash"
  | "no_mutation"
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
  /** Whether the refused or failed invocation executed, partially or completely. */
  executed: boolean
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
  /** Approximate character location in malformed encoded argument text. */
  location?: { position: number; line: number; column: number }
  /** A bounded excerpt around the localized encoding defect. */
  excerpt?: string
  /** Whether JSON or ABE encoding is active for this repair. */
  encoding_policy?: "json" | "abe" | "mixed"
  /** No mutation is claimed for argument reconstruction failures. */
  mutation_occurred?: boolean
  source_version?: "changed" | "unchanged"
  /** A complete failed invocation can be corrected without repeating its payload. */
  repair_call_id?: string
  /** The smallest correction map accepted by repair_tool_call. */
  repair_corrections?: Record<string, unknown>
  repair_instructions?: string
  original_arguments_available?: boolean
}

export const argumentFailure = (
  code: ToolErrorCode,
  message: string,
  extra: {
    required_argument?: string
    candidates?: string[]
    recovery?: string
    current_text?: string
    total_lines?: number
    location?: { position: number; line: number; column: number }
    excerpt?: string
    encoding_policy?: "json" | "abe" | "mixed"
    mutation_occurred?: false
    source_version?: "changed" | "unchanged"
    repair_call_id?: string
    repair_corrections?: Record<string, unknown>
    repair_instructions?: string
    original_arguments_available?: boolean
  } = {}
): ToolErrorDetail => ({ code, message, executed: false, ...extra })

/** A tool's contract said one thing and the call brought another. */
export class ToolArgumentError extends Error 
{
  constructor(public readonly detail: ToolErrorDetail) 
{
    super(detail.message)
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** What a JSON value is, as it reads in a message. */
export const jsonType = (value: unknown): string => 
{
  if (value === null) return "null"
  if (Array.isArray(value)) return "an array"
  if (isPlainObject(value)) return "an object"
  return typeof value
}

/** A value as the model wrote it, for a message: text as text, anything else as its JSON. */
export const describeValue = (value: unknown): string => 
{
  if (typeof value === "string") return value
  try 
{
    return JSON.stringify(value) ?? String(value)
  }
 catch 
{
    return String(value)
  }
}

/** Whether the call sent this field at all; an explicit null is not the same as an absent one. */
export const argumentWasSent = (args: ToolArguments, name: string): boolean =>
  Object.prototype.hasOwnProperty.call(args, name)

/** The arguments as one object of values, or why they are not one. */
export const argumentObject = (args: unknown, tool: string): ToolArguments => 
{
  if (isPlainObject(args)) return args
  if (typeof args === "string") 
{
    try 
{
      const parsed: unknown = JSON.parse(args)
      if (isPlainObject(parsed)) return parsed
    }
 catch 
{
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
export const textArgument = (subject: string, name: string, args: ToolArguments): string | undefined => 
{
  const value = args[name]
  if (!argumentWasSent(args, name)) return undefined
  if (value === null) 
{
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be text, not null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON string.`
      })
    )
  }
  if (typeof value !== "string") 
{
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
export const flagArgument = (subject: string, name: string, args: ToolArguments): boolean => 
{
  const value = args[name]
  if (typeof value === "boolean") return value
  if (!argumentWasSent(args, name)) return false
  if (value === null) 
{
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be true or false, got null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON boolean.`
      })
    )
  }
  if (typeof value === "string") 
{
    const text = value.trim().toLowerCase()
    if (text === "") return false
    if (text === "true") return true
    if (text === "false") return false
  }
  throw new ToolArgumentError(
    argumentFailure("invalid_argument_type", `${subject}: ${name} must be true or false, got ${typeof value === "string" ? JSON.stringify(value) : `"${describeValue(value)}"`}.`, {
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
export const numberArgument = (subject: string, name: string, args: ToolArguments): number | undefined => 
{
  const value = args[name]
  if (!argumentWasSent(args, name)) return undefined
  if (value === null) 
{
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON number, not null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON number.`
      })
    )
  }
  if (typeof value === "number") 
{
    if (!Number.isFinite(value)) throw new ToolArgumentError(argumentFailure("invalid_argument_type", `${subject}: ${name} must be a finite JSON number.`, { required_argument: name }))
    return value
  }
  if (typeof value === "string") 
{
    const text = value.trim()
    if (text === "") return undefined
    const number = Number(text)
    if (!Number.isFinite(number)) 
{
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
): number | undefined => 
{
  const value = args[name]
  if (!argumentWasSent(args, name)) return undefined
  if (value === null) 
{
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON integer, not null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON integer.`
      })
    )
  }
  let number: number
  if (typeof value === "number") number = value
  else if (typeof value === "string") 
{
    const text = value.trim()
    if (text === "") return undefined
    number = /^\d+(\.0+)?$/.test(text) ? Number(text) : 0
  }
 else 
{
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON number, not ${jsonType(value)}.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON integer.`
      })
    )
  }
  if (!Number.isInteger(number) || number < 1) 
{
    throw new ToolArgumentError(
      argumentFailure("invalid_range", `${subject}: ${name} must be ${phrasing}, got ${typeof value === "string" ? JSON.stringify(value) : `"${describeValue(value)}"`}.`, {
        required_argument: name,
        recovery: `Send ${name} as ${phrasing}.`
      })
    )
  }
  return number
}

/** An array or object the tool will use as a structure. A JSON string is read as JSON; nothing is flattened into text. */
export const structureArgument = (subject: string, name: string, args: ToolArguments): unknown[] | Record<string, unknown> | undefined => 
{
  const value = args[name]
  if (!argumentWasSent(args, name)) return undefined
  if (value === null) 
{
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${subject}: ${name} must be a JSON array or object, not null.`, {
        required_argument: name,
        recovery: `Send ${name} as a JSON array or object.`
      })
    )
  }
  if (Array.isArray(value) || isPlainObject(value)) return value
  if (typeof value === "string") 
{
    try 
{
      const parsed: unknown = JSON.parse(value)
      if (Array.isArray(parsed) || isPlainObject(parsed)) return parsed
    }
 catch 
{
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
export const declaredTypeOf = (type: string | undefined): "string" | "integer" | "boolean" | "array" | "object" => 
{
  switch (type) 
{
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

const argumentRecoveryNotes = new WeakMap<ToolArguments, readonly string[]>()

export const getArgumentRecoveryNotes = (args: ToolArguments): readonly string[] =>
  argumentRecoveryNotes.get(args) ?? []

const schemaType = (schema: ArgumentJsonSchema | undefined): string | undefined =>
  typeof schema?.type === "string" ? (schema.type as string) : undefined

/** The types a schema node names for itself, one or several. What its alternatives allow is counted separately. */
const nodeTypes = (schema: ArgumentJsonSchema | undefined): string[] => 
{
  if (!schema) return []
  if (typeof schema.type === "string") return [schema.type]
  if (Array.isArray(schema.type)) return schema.type.filter((entry) => typeof entry === "string")
  return []
}

/** A value's own JSON type, as a schema names it: integer and number apart, null its own type. */
export const valueTypeOf = (value: unknown): string => 
{
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (isPlainObject(value)) return "object"
  if (typeof value === "number") return Number.isSafeInteger(value) ? "integer" : "number"
  return typeof value
}

/** The branches a schema allows the value through: anyOf and oneOf name alternatives, allOf names several at once. */
const unionBranches = (schema: ArgumentJsonSchema | undefined): ArgumentJsonSchema[] => 
{
  if (!schema) return []
  const branches: ArgumentJsonSchema[] = []
  for (const key of ["anyOf", "oneOf"]) 
{
    const named = schema[key]
    for (const branch of Array.isArray(named) ? named : []) 
{
      if (isPlainObject(branch)) branches.push(branch as ArgumentJsonSchema)
    }
  }
  return branches
}

const allOfBranches = (schema: ArgumentJsonSchema | undefined): ArgumentJsonSchema[] => 
{
  if (!schema || !Array.isArray(schema.allOf)) return []
  return schema.allOf.filter((branch) => isPlainObject(branch)) as ArgumentJsonSchema[]
}

/**
 * What a schema allows, counting its own type, its alternatives and a nullable flag.
 * A property that names several types allows several: nothing here chooses one of them for it.
 */
export const permittedSchemaTypes = (schema: ArgumentJsonSchema | undefined): string[] => 
{
  if (!schema) return []
  const types = nodeTypes(schema)
  for (const branch of unionBranches(schema)) types.push(...permittedSchemaTypes(branch))
  for (const branch of allOfBranches(schema)) types.push(...permittedSchemaTypes(branch))
  if (schema.nullable === true) types.push("null")
  return [...new Set(types)]
}

const typeLabel = (type: string): string =>
  type === "string"
    ? "text"
    : type === "integer"
      ? "an integer"
      : type === "number"
        ? "a number"
        : type === "boolean"
          ? "true or false"
          : type === "array"
            ? "an array"
            : type === "object"
              ? "an object"
              : type

const typesPhrase = (types: string[]): string =>
  types.length === 1 ? typeLabel(types[0]) : `one of ${types.map(typeLabel).join(", ")}`

const invalidSchemaArgument = (
  tool: string,
  name: string,
  expected: string,
  value: unknown,
  detail?: string
): never => 
{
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

const rejectDeclaredType = (tool: string, name: string, permitted: string[], value: unknown): never => 
{
  if (permitted.length === 1) 
{
    const type = permitted[0]
    if (type === "string" && tool === "read_file" && name === "full_file") 
{
      throw new ToolArgumentError(argumentFailure("invalid_argument_type", `${tool}: full_file must be true or false, got ${describeValue(value)}.`, { required_argument: name, recovery: "Send full_file as true or false." }))
    }
    if (type === "string" && tool === "edit_lines" && name.endsWith(".operation")) 
{
      throw new ToolArgumentError(argumentFailure("invalid_range", `${tool}: ${name} must be a string operation; use "operation", not "type".`, { required_argument: name, recovery: "Send \"operation\" as replace, delete, insert_before, insert_after, or replace_text." }))
    }
    if ((type === "integer" || type === "number") && tool === "query_evidence" && name === "start_line") 
{
      throw new ToolArgumentError(argumentFailure("invalid_argument_type", `${tool}: start_line must be integer, got ${valueTypeOf(value)}.`, { required_argument: name, recovery: "Send start_line as a JSON integer." }))
    }
    if ((type === "integer" || type === "number") && tool === "read_file" && name === "start_line") 
{
      throw new ToolArgumentError(argumentFailure("invalid_argument_type", `${tool}: start_line must be a line number from 1, got ${describeValue(value)}.`, { required_argument: name, recovery: "Send start_line as a JSON integer." }))
    }
    if ((type === "integer" || type === "number") && tool === "edit_lines") 
{
      throw new ToolArgumentError(argumentFailure("invalid_range", `${tool}: ${name} must be an integer or range coordinate, got ${describeValue(value)}.`, { required_argument: name, recovery: "Send 1-based integer coordinates." }))
    }
  }
  const phrase = typesPhrase(permitted)
  throw new ToolArgumentError(
    argumentFailure("invalid_argument_type", `${tool}: ${name} must be ${phrase}, got ${jsonType(value)}.`, {
      required_argument: name,
      recovery: `Send ${name} as a JSON ${phrase}.`
    })
  )
}

const boundedExcerpt = (text: string, position: number, radius = 72): string => 
{
  const safe = Math.max(0, Math.min(text.length, position))
  const start = Math.max(0, safe - radius)
  const end = Math.min(text.length, safe + radius)
  return `${start ? "..." : ""}${text.slice(start, end).replace(/\r/g, "\\r").replace(/\n/g, "\\n")}${end < text.length ? "..." : ""}`
}

const jsonLocation = (text: string, error: unknown): { position: number; line: number; column: number } => 
{
  const message = error instanceof Error ? error.message : String(error)
  const match = message.match(/position\s+(\d+)/i) ?? message.match(/at character\s+(\d+)/i)
  const position = match ? Math.max(0, Math.min(text.length, Number(match[1]))) : 0
  const before = text.slice(0, position)
  const line = before.split("\n").length
  const column = position - before.lastIndexOf("\n")
  return { position, line, column }
}

const stripTrailingCommas = (text: string): string => 
{
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) 
{
    const char = text[i]
    if (inString) 
{
      out += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === "\"") inString = false
      continue
    }
    if (char === "\"") inString = true
    if (char === ",") 
{
      let next = i + 1
      while (next < text.length && /\s/.test(text[next])) next++
      if (text[next] === "}" || text[next] === "]") continue
    }
    out += char
  }
  return out
}

const repairEmbeddedQuotes = (text: string): string => 
{
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) 
{
    const char = text[i]
    if (!inString) 
{
      out += char
      if (char === "\"") inString = true
      continue
    }
    if (escaped) 
{
      out += char
      escaped = false
      continue
    }
    if (char === "\\") 
{
      out += char
      escaped = true
      continue
    }
    if (char === "\"") 
{
      let next = i + 1
      while (next < text.length && /\s/.test(text[next])) next++
      if (text[next] === ":" || text[next] === "," || text[next] === "}" || text[next] === "]") 
{
        inString = false
        out += char
      }
 else 
{
        out += "\\\""
      }
      continue
    }
    out += char
  }
  return out
}

const repairMissingCommas = (text: string): string => 
{
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) 
{
    const char = text[i]
    if (inString) 
{
      out += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === "\"") inString = false
      continue
    }
    if (char === "\"") 
{
      let close = i + 1
      escaped = false
      while (close < text.length) 
{
        if (escaped) escaped = false
        else if (text[close] === "\\") escaped = true
        else if (text[close] === "\"") break
        close++
      }
      if (close < text.length) 
{
        let next = close + 1
        while (next < text.length && /\s/.test(text[next])) next++
        out += text.slice(i, close + 1)
        i = close
        if (text[next] === "\"") out += ","
        continue
      }
    }
    out += char
  }
  return out
}

const repairUnknownBackslashes = (text: string): string => 
{
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) 
{
    const char = text[i]
    if (!inString) 
{
      out += char
      if (char === "\"") inString = true
      continue
    }
    if (escaped) 
{
      out += char
      escaped = false
      continue
    }
    if (char === "\\") 
{
      const next = text[i + 1]
      if (next && "\"\\bfnrtu/".includes(next)) 
{
        out += char
        escaped = true
      }
 else 
{
        out += "\\\\"
      }
      continue
    }
    if (char === "\"") inString = false
    out += char
  }
  return out
}

/** Whether a value can be read as the type a schema node declares: a whole number is both. */
const fitsType = (declared: string, actual: string): boolean =>
  declared === actual || (declared === "integer" && actual === "number") || (declared === "number" && actual === "integer")

/**
 * A value against the schema node that declares it. What the node states for itself is checked
 * here; a node that only names alternatives accepts any value that fits one of them, and what
 * those alternatives mean is left to the tool that declared them.
 */
const validateArgumentSchema = (
  tool: string,
  name: string,
  value: unknown,
  schema: ArgumentJsonSchema
): void => 
{
  const declared = schemaType(schema)
  if (declared && !fitsType(declared, valueTypeOf(value))) rejectDeclaredType(tool, name, [declared], value)

  if (declared === "string") 
{
    const textValue = value as string
    if (tool === "edit_lines" && (name.endsWith(".old_text") || name.endsWith(".content"))) 
{
      if (name.endsWith(".old_text") && (!textValue.length || /[\r\n]/.test(textValue))) 
{
        throw new ToolArgumentError(argumentFailure("invalid_range", `${tool}: ${name} must be a non-empty single-line substring.`, {
          required_argument: name,
          recovery: "Send old_text as a nonempty literal string without newline or carriage return."
        }))
      }
      if (name.endsWith(".content") && /[\r\n]/.test(textValue)) 
{
        throw new ToolArgumentError(argumentFailure("invalid_range", `${tool}: ${name} cannot hold a newline or carriage return for replace_text.`, {
          required_argument: name,
          recovery: "Send replace_text content as a one-line string."
        }))
      }
    }
    if (typeof schema.minLength === "number" && textValue.length < schema.minLength) 
{
      invalidSchemaArgument(tool, name, "a non-empty string", value)
    }
    if (typeof schema.pattern === "string") 
{
      try 
{
        if (!new RegExp(schema.pattern).test(textValue)) invalidSchemaArgument(tool, name, `text matching ${schema.pattern}`, value)
      }
 catch 
{
        invalidSchemaArgument(tool, name, "text matching the declared pattern", value)
      }
    }
  }
 else if (declared === "integer" || declared === "number") 
{
    const numberValue = value as number
    if (!Number.isFinite(numberValue)) invalidSchemaArgument(tool, name, typeLabel(declared), value)
    if (declared === "integer" && !Number.isSafeInteger(numberValue)) 
{
      if (tool === "edit_lines") 
{
        throw new ToolArgumentError(argumentFailure("invalid_range", `${tool}: ${name} must be a 1-based integer coordinate.`, {
          required_argument: name,
          recovery: "Send a whole integer coordinate."
        }))
      }
      invalidSchemaArgument(tool, name, "an integer", value)
    }
    if (typeof schema.minimum === "number" && numberValue < schema.minimum) 
{
      if (tool === "edit_lines") 
{
        throw new ToolArgumentError(argumentFailure("invalid_range", `${tool}: ${name} must be at least ${schema.minimum}.`, {
          required_argument: name,
          recovery: "Send a 1-based integer coordinate."
        }))
      }
      invalidSchemaArgument(tool, name, `a value at least ${schema.minimum}`, value)
    }
    if (typeof schema.maximum === "number" && numberValue > schema.maximum) 
{
      invalidSchemaArgument(tool, name, `a value at most ${schema.maximum}`, value)
    }
  }
 else if (declared === "array") 
{
    const arrayValue = value as unknown[]
    if (typeof schema.minItems === "number" && arrayValue.length < schema.minItems) 
{
      invalidSchemaArgument(tool, name, `an array with at least ${schema.minItems} items`, value)
    }
    if (isPlainObject(schema.items)) 
{
      arrayValue.forEach((item, index) =>
        validateArgumentSchema(tool, `${name}[${index}]`, item, schema.items as ArgumentJsonSchema)
      )
    }
  }
 else if (declared === "object") 
{
    const objectValue = value as Record<string, unknown>
    if (Array.isArray(schema.required)) 
{
      for (const required of schema.required) 
{
        if (typeof required === "string" && !argumentWasSent(objectValue, required)) 
{
          if (tool === "edit_lines" && name.includes("edits")) 
{
            throw new ToolArgumentError(
              argumentFailure("invalid_range", `${tool}: ${name}.${required} is required. Use "operation" for the operation key; "type" and "op" are not operation keys.`, {
                required_argument: `${name}.${required}`,
                recovery: `Send ${required} for this edit operation.`
              })
            )
          }
          if (tool === "edit_lines" && name.startsWith("edits[")) 
{
            throw new ToolArgumentError(
              argumentFailure("invalid_range", `${tool}: ${name}.${required} is required.`, {
                required_argument: `${name}.${required}`,
                recovery: `Send ${required} for this edit operation.`
              })
            )
          }
          throw new ToolArgumentError(
            argumentFailure("missing_argument", `${tool}: ${name}.${required} is required.`, {
              required_argument: `${name}.${required}`,
              recovery: `Send ${name}.${required} as part of the JSON object.`
            })
          )
        }
      }
    }
    if (isPlainObject(schema.properties)) 
{
      for (const [property, propertySchema] of Object.entries(schema.properties)) 
{
        if (argumentWasSent(objectValue, property) && isPlainObject(propertySchema)) 
{
          validateArgumentSchema(tool, `${name}.${property}`, objectValue[property], propertySchema)
        }
      }
      if (schema.additionalProperties === false) 
{
        const propertyDefinitions = schema.properties as Record<string, unknown>
        const unexpected = Object.keys(objectValue).find((property) => !Object.prototype.hasOwnProperty.call(propertyDefinitions, property))
        if (unexpected) invalidSchemaArgument(tool, `${name}.${unexpected}`, "a declared object property", objectValue[unexpected])
      }
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((choice) => Object.is(choice, value))) 
{
    if (tool === "edit_lines" && name.endsWith(".operation")) 
{
      throw new ToolArgumentError(
        argumentFailure("invalid_range", `${tool}: ${name} must name one of ${schema.enum.map(describeValue).join(", ")}; received ${JSON.stringify(value)}. "type" and "op" are not operation keys.`, {
          required_argument: name,
          recovery: "Send \"operation\" as one of replace, delete, insert_before, insert_after, or replace_text."
        })
      )
    }
    invalidSchemaArgument(tool, name, `one of ${schema.enum.map(describeValue).join(", ")}`, value)
  }
}


export type ArgumentRecovery =
  | {
  recovered: true
  value: unknown
  encoding: "json" | "abe" | "mixed"
  repairs: readonly string[]
} | {
  recovered: false
  encoding: "json" | "abe" | "mixed"
  error: string
  location: { position: number; line: number; column: number }
  excerpt: string
}

/**
 * Recovers one JSON-encoded array or object at the shared argument boundary.
 * It accepts only candidates that parse and validate against the declared
 * schema; if more than one distinct valid interpretation remains, recovery
 * refuses rather than choosing one.
 */
export const recoverEncodedArgument = (
  tool: string,
  name: string,
  text: string,
  schema: ArgumentJsonSchema,
  encoding: "json" | "abe" | "mixed" = "json"
): ArgumentRecovery => 
{
  const candidates: Array<{ value: unknown; repair: string }> = []
  const consider = (candidate: string, repair: string) => 
{
    try 
{
      let parsed: unknown = JSON.parse(candidate)
      for (let depth = 0; depth < 3; depth++) 
{
        if (typeof parsed !== "string") break
        parsed = JSON.parse(parsed)
      }
      validateArgumentSchema(tool, name, parsed, schema)
      const key = JSON.stringify(parsed)
      if (!candidates.some((entry) => JSON.stringify(entry.value) === key)) 
{
        candidates.push({ value: parsed, repair })
      }
    }
 catch 
{
      // A candidate that is not valid JSON or does not satisfy the schema is not recovery.
    }
  }

  consider(text, "none")
  const trailing = stripTrailingCommas(text)
  if (trailing !== text) consider(trailing, "removed trailing commas")
  const missingCommas = repairMissingCommas(trailing)
  if (missingCommas !== trailing) consider(missingCommas, "inserted missing structural commas")
  const quoted = repairEmbeddedQuotes(missingCommas)
  if (quoted !== missingCommas) consider(quoted, "escaped embedded quotation marks")
  const backslash = repairUnknownBackslashes(quoted)
  if (backslash !== quoted) consider(backslash, "escaped backslashes")

  if (candidates.length === 1) 
{
    return {
      recovered: true,
      value: candidates[0].value,
      encoding,
      repairs: candidates[0].repair === "none" ? [] : [candidates[0].repair]
    }
  }
  let originalError: unknown = candidates.length === 0
    ? new SyntaxError("The supplied encoded argument is malformed.")
    : new SyntaxError("The supplied encoded argument has more than one valid interpretation.")
  try 
{
    JSON.parse(text)
  }
 catch (error) 
{
    originalError = error
  }
  const location = jsonLocation(text, originalError)
  return {
    recovered: false,
    encoding,
    error: candidates.length === 0
      ? "No unique schema-valid repair was found."
      : "Multiple distinct schema-valid repairs were found.",
    location,
    excerpt: boundedExcerpt(text, location.position)
  }
}

/**
 * Shared provider-bound argument normalization.
 *
 * A value that already is one of the types a schema allows is kept as it came:
 * several alternatives mean several ways to be valid, so nothing here has to guess
 * which one the model meant. Strings are read as JSON only when text is not one of the
 * types the schema names. Declared string arguments, including source code, are never
 * parsed or rewritten. Contents are then checked against the schema the call was validated with.
 */
const normalizeEditLinesRanges = (tool: string, value: unknown): unknown => 
{
  if (tool !== "edit_lines" || !Array.isArray(value)) return value
  return value.map((edit) => 
{
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) return edit
    const range = edit as Record<string, unknown>
    if (
      (range.operation === "replace" || range.operation === "delete") &&
      Object.prototype.hasOwnProperty.call(range, "start_line") &&
      !Object.prototype.hasOwnProperty.call(range, "end_line")
    ) 
{
      return { ...range, end_line: range.start_line }
    }
    return edit
  })
}

export const normalizeDeclaredArguments = (
  tool: string,
  parameters: readonly { name: string; type?: string; optional?: boolean; schema?: ArgumentJsonSchema }[],
  args: ToolArguments,
  schema?: ArgumentJsonSchema
): ToolArguments => 
{
  const result = { ...args }
  const recoveries: string[] = []
  const topSchema = schema ?? {}
  const properties = isPlainObject(topSchema.properties)
    ? topSchema.properties as Record<string, ArgumentJsonSchema>
    : {}
  const required = new Set(Array.isArray(topSchema.required)
    ? topSchema.required.filter((name): name is string => typeof name === "string")
    : [])

  for (const parameter of parameters) 
{
    const propertySchema = properties[parameter.name]
    const declared = propertySchema ?? parameter.schema ?? { type: parameter.type ?? "string" }
    const allowed = permittedSchemaTypes(declared)
    const permitted = allowed.length ? allowed : [parameter.type ?? "string"]

    if (!argumentWasSent(result, parameter.name)) 
{
      if (
        (permitted.includes("array") || permitted.includes("object")) &&
        (!parameter.optional || required.has(parameter.name))
      ) 
{
        throw new ToolArgumentError(
          argumentFailure("missing_argument", `${tool}: missing required argument ${parameter.name}.`, {
            required_argument: parameter.name,
            recovery: `Send ${parameter.name} in the arguments object.`
          })
        )
      }
      continue
    }

    const value = result[parameter.name]

    if (typeof value === "string" && !permitted.includes("string")) 
{
      if (permitted.includes("integer") || permitted.includes("number")) 
{
        const text = value.trim()
        const number = text === "" ? NaN : Number(text)
        if (Number.isFinite(number)) 
{
          validateArgumentSchema(tool, parameter.name, number, declared)
          result[parameter.name] = number
          continue
        }
        if (tool === "read_file" || tool === "query_evidence") continue
      }
      if (permitted.includes("boolean")) 
{
        const text = value.trim().toLowerCase()
        if (text === "true" || text === "false") 
{
          const boolean = text === "true"
          validateArgumentSchema(tool, parameter.name, boolean, declared)
          result[parameter.name] = boolean
          continue
        }
        if (tool === "read_file" || tool === "query_evidence") continue
      }
      if (permitted.includes("array") || permitted.includes("object")) 
{
        try 
{
          let direct: unknown = JSON.parse(value)
          for (let depth = 0; depth < 3; depth++) 
{
            if (typeof direct !== "string") break
            direct = JSON.parse(direct)
          }
          direct = normalizeEditLinesRanges(tool, direct)
          if (tool === "edit_lines" && Array.isArray(direct)) 
{
            direct = normalizeToolArguments(tool, { ...result, edits: direct }).edits
          }
          validateArgumentSchema(tool, parameter.name, direct, declared)
          result[parameter.name] = direct
          continue
        }
 catch (error) 
{
          if (error instanceof ToolArgumentError) throw error
        }
        const recovered = recoverEncodedArgument(tool, parameter.name, value, declared)
        if (recovered.recovered) 
{
          result[parameter.name] = recovered.value
          if (recovered.repairs.length) 
{
            recoveries.push(`${parameter.name}: ${recovered.repairs.join(", ")}`)
          }
          continue
        }
        const location = recovered.location
        const named = permitted.length === 1 ? permitted[0] : permitted.join(" or ")
        throw new ToolArgumentError(
          argumentFailure(
            "malformed_arguments",
            `${tool}: ${parameter.name} is a malformed JSON-encoded ${named} at line ${location.line} column ${location.column}. ${recovered.error} No mutation occurred.`,
            {
              required_argument: parameter.name,
              recovery: `Send ${parameter.name} as a direct JSON ${named}; for ABE, use the active ABE delimiter policy for source strings.`,
              location,
              excerpt: recovered.excerpt,
              encoding_policy: recovered.encoding,
              mutation_occurred: false
            }
          )
        )
      }
    }

    let normalizedValue = normalizeEditLinesRanges(tool, value)
    if (tool === "edit_lines" && parameter.name === "edits" && Array.isArray(normalizedValue)) 
{
      normalizedValue = normalizeToolArguments(tool, { ...result, edits: normalizedValue }).edits
    }
    result[parameter.name] = normalizedValue
    validateArgumentSchema(tool, parameter.name, normalizedValue, declared)
  }

  if (recoveries.length) argumentRecoveryNotes.set(result, recoveries)
  return result
}

/**
 * Proposed targeted invocation repair contract. It changes only one named
 * argument in a preserved invocation envelope, re-runs complete schema
 * validation, and never executes or partially executes mutations. Observations
 * and invocation IDs remain the durable evidence keys; this function is the
 * reconstruction boundary, before normal source-fingerprint and authorization
 * checks.
 */
export interface TargetedArgumentRepairRequest {
  observationId: string
  tool: string
  argument: string
  replacement: unknown
}

export const prepareTargetedArgumentRepair = (
  original: ToolArguments,
  repair: TargetedArgumentRepairRequest,
  parameters: readonly { name: string; type?: string; optional?: boolean; schema?: ArgumentJsonSchema }[],
  schema?: ArgumentJsonSchema
): { repaired: ToolArguments } | { error: string } => 
{
  if (!argumentWasSent(original, repair.argument)) 
{
    return { error: `The repaired argument ${repair.argument} was not present in invocation ${repair.observationId}.` }
  }
  const candidate = { ...original, [repair.argument]: repair.replacement }
  try 
{
    return { repaired: normalizeDeclaredArguments(repair.tool, parameters, candidate, schema) }
  }
 catch (error) 
{
    return { error: error instanceof Error ? error.message : "The targeted repair did not satisfy the tool schema." }
  }
}

/**
 * Each argument the tool advertises, checked against what it advertises: a type
 * that does not match is refused before the handler runs, and nothing the call
 * sent is dropped on the way. Fields the tool does not advertise are left for
 * the handler, which has accepted them since they were added.
 */
export const checkDeclaredArguments = (
  tool: string,
  parameters: { name: string; optional?: boolean; type?: string; schema?: ArgumentJsonSchema }[],
  args: ToolArguments
): void => 
{
  for (const parameter of parameters) 
{
    if (!argumentWasSent(args, parameter.name)) continue
    const value = args[parameter.name]
    const allowed = permittedSchemaTypes(parameter.schema)
    const permitted = allowed.length ? allowed : [declaredTypeOf(parameter.type)]
    // A value that is one of the types the tool advertises reads as itself; text still reads
    // as the number, flag or structure it spells, because a call written as text can only write text.
    const reads = permitted.some((type) => fitsType(type, valueTypeOf(value))) || (typeof value === "string" && !permitted.includes("string"))
    if (reads) continue
    const named = permitted.length === 1 ? permitted[0] : permitted.join(", ")
    throw new ToolArgumentError(
      argumentFailure("invalid_argument_type", `${tool}: ${parameter.name} must be ${named}, not ${jsonType(value)}.`, {
        required_argument: parameter.name,
        recovery: `Send ${parameter.name} as a JSON ${named}${parameter.optional ? ", or leave it out" : ""}.`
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
