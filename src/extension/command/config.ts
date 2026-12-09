/**
 * Stage 5's managed-command configuration, read from the project's own
 * `<projectHome>/.twinny/config.json` under a `commands` section, through the shared document reader
 * the evidence and Git sections already use. This is the single source of truth for command limits: no
 * value here is mirrored as an independently mutable VS Code setting, and nothing writes or resets a
 * user's file.
 *
 * A missing file uses the documented defaults. An unreadable, corrupt or invalid file is reported as an
 * actionable error naming the key that failed; it is never silently fallen back on. Keys outside
 * `commands` are preserved as they are and reported as read-but-not-used.
 *
 * The three duration keys stay independent, because conflating them is the failure this module exists to
 * prevent: `executionTimeoutMs` bounds how long a process may run, `toolCallWaitMs` bounds how long a tool
 * call waits for a result it asked for, and `hostWaitTimeoutMs` bounds how long the host waits on a
 * `wait` request. None is derived from another, none is aliased, and a wait timeout never extends an
 * execution timeout or turns one into success.
 */
import { isRecord } from "../../common/guards"
import type { ManagedCommandConfig, MutationConcurrency, NativeToolPreference, PollingBackoffConfig, SynchronousWaitConfig } from "../../common/managed-command-contract"
import { type ConfigProblem, createDocumentSource, type DocumentReading,otherKeysOf, readProjectConfigDocument } from "../todos/project-config"

export { PROJECT_CONFIG_NAME } from "../todos/project-config"

/** The section this reader owns. */
export const COMMANDS_KEY = "commands"

/** The documented defaults, used only when the file names no value of its own. Four sessions apply when experimental concurrency is enabled; a single session is the default in force. */
export const DEFAULT_COMMAND_CONFIG: ManagedCommandConfig = {
  defaultSessionMode: "single",
  experimentalConcurrency: false,
  maxSessionsPerProject: 8,
  maxSessionsPerConversation: 4,
  maxConcurrentSessions: 4,
  maxConcurrentExecutionsPerProject: 4,
  maxForegroundExecutionsPerSession: 1,
  maxOutputCaptureBytesPerExecution: 2_000_000,
  maxOutputPreviewChars: 4_000,
  executionTimeoutMs: 120_000,
  toolCallWaitMs: 30_000,
  hostWaitTimeoutMs: 60_000,
  mutationConcurrency: "serialize_mutating",
  nativeToolPreference: "recommend",
  terminalPresentation: "tools_terminal",
  recovery: "host_restart_lost",
  platformTarget: "linux",
  synchronousWait: { allowanceMs: 6000, enforce: true },
  pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: true }
}

/** The documented default counts as the plan freezes them. */
export const MANAGED_COMMAND_DEFAULTS = {
  experimentalConcurrencyEnabled: false,
  defaultSessionCount: 1,
  experimentalMaxConcurrentSessions: 4
} as const

const NUMERIC_KEYS = ["maxSessionsPerProject", "maxSessionsPerConversation", "maxConcurrentSessions", "maxConcurrentExecutionsPerProject", "maxOutputCaptureBytesPerExecution", "maxOutputPreviewChars", "executionTimeoutMs", "toolCallWaitMs", "hostWaitTimeoutMs"] as const
const ENUM_KEYS = ["mutationConcurrency", "nativeToolPreference", "terminalPresentation", "recovery"] as const

const BOUNDS: Record<(typeof NUMERIC_KEYS)[number], { min: number; max: number }> = {
  maxSessionsPerProject: { min: 1, max: 64 },
  maxSessionsPerConversation: { min: 1, max: 32 },
  maxConcurrentSessions: { min: 1, max: 16 },
  maxConcurrentExecutionsPerProject: { min: 1, max: 64 },
  maxOutputCaptureBytesPerExecution: { min: 1, max: 1_000_000_000 },
  maxOutputPreviewChars: { min: 1, max: 100_000 },
  executionTimeoutMs: { min: 1, max: 3_600_000 },
  toolCallWaitMs: { min: 1, max: 600_000 },
  hostWaitTimeoutMs: { min: 1, max: 3_600_000 }
}

/** Fixed by the contract; a file cannot set them to anything else. */
const FIXED = { defaultSessionMode: "single", maxForegroundExecutionsPerSession: 1, platformTarget: "linux" }

const ENUMS: Record<string, readonly string[]> = {
  mutationConcurrency: ["serialize_mutating", "refuse_mutating"],
  nativeToolPreference: ["off", "recommend", "enforce", "disabled", "advisory", "strict"],
  terminalPresentation: ["tools_terminal", "session_terminal", "none"],
  recovery: ["host_restart_lost", "session_reconnect"]
}

/** A key that would name more than one duration is refused: the three waits must not be aliased. */
const ALIASED_DURATION_KEYS = ["timeoutMs", "timeout", "waitTimeoutMs", "waitMs", "maxRuntimeMs"]

/** Nested object keys with their sub-field bounds. */
const NESTED_OBJECT_KEYS = {
  synchronousWait: {
    numeric: { allowanceMs: { min: 100, max: 600000 } },
    boolean: ["enforce"]
  },
  pollingBackoff: {
    numeric: { initialMs: { min: 100, max: 120000 }, multiplier: { min: 1, max: 64 }, maxMs: { min: 1000, max: 300000 } },
    boolean: ["enforced"]
  }
}

/** Validate one nested object against its sub-key rules. */
const validateNested = (given: Record<string, unknown>, file: string): ConfigProblem | undefined => {
  const problems: string[] = []
  for (const [parentKey, schema] of Object.entries(NESTED_OBJECT_KEYS)) {
    if (given[parentKey] === undefined) continue
    const obj = given[parentKey]
    if (!isRecord(obj)) {
      problems.push(`commands.${parentKey} must be a JSON object`)
      continue
    }
    for (const [subKey, bounds] of Object.entries(schema.numeric)) {
      if ((obj as Record<string, unknown>)[subKey] === undefined) continue
      const value = wholeNumber((obj as Record<string, unknown>)[subKey])
      if (value === undefined) problems.push(`commands.${parentKey}.${subKey} must be a whole positive number`)
      else if (value < bounds.min || value > bounds.max)
        problems.push(`commands.${parentKey}.${subKey} ${value} is outside the documented range ${bounds.min}-${bounds.max}`)
    }
    for (const subKey of schema.boolean) {
      if ((obj as Record<string, unknown>)[subKey] === undefined) continue
      if (typeof (obj as Record<string, unknown>)[subKey] !== "boolean")
        problems.push(`commands.${parentKey}.${subKey} must be true or false`)
    }
  }
  if (problems.length === 0) return undefined
  return { path: file, reason: `${problems.join("; ")}; the file was left as it is` }
}

const wholeNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined

/** One line per problem, in the words a user can act on. */
const validateCommands = (given: Record<string, unknown>, file: string): ConfigProblem | undefined => {
  const problems: string[] = []
  for (const key of NUMERIC_KEYS) {
    if (given[key] === undefined) continue
    const value = wholeNumber(given[key])
    if (value === undefined) problems.push(`commands.${key} must be a whole nonnegative number`)
    else if (value < BOUNDS[key].min || value > BOUNDS[key].max)
      problems.push(`commands.${key} ${value} is outside the documented range ${BOUNDS[key].min}-${BOUNDS[key].max}`)
  }
  for (const [key, allowed] of Object.entries(ENUMS)) {
    if (given[key] === undefined) continue
    const value = given[key]
    if (typeof value !== "string" || !allowed.includes(value))
      problems.push(`commands.${key} must be one of ${allowed.map((name) => `"${name}"`).join(", ")}, not ${JSON.stringify(value)}`)
  }
  for (const [key, fixed] of Object.entries(FIXED)) {
    if (given[key] === undefined) continue
    if (given[key] !== fixed) problems.push(`commands.${key} is fixed at "${fixed}" by the contract; it cannot be set to ${JSON.stringify(given[key])}`)
  }
  for (const key of ALIASED_DURATION_KEYS) {
    if (given[key] === undefined) continue
    problems.push(`commands.${key} aliases a duration: executionTimeoutMs, toolCallWaitMs and hostWaitTimeoutMs are read separately and never derived from one another`)
  }
  if ("experimentalConcurrency" in given && typeof given.experimentalConcurrency !== "boolean")
    problems.push("commands.experimentalConcurrency must be true or false")
  const nestedProblem = validateNested(given, file)
  if (nestedProblem) return { path: file, reason: `${problems.join("; ")}${problems.length ? "; " : ""}${nestedProblem.reason.replace(/; the file was left as it is$/, "")}; the file was left as it is` }
  if (problems.length === 0) return undefined
  return { path: file, reason: `${problems.join("; ")}; the file was left as it is` }
}

/** What the `commands` section says, or the problem it has. */
export interface EffectiveCommandConfig {
  path: string
  source: "defaults" | "config.json"
  config: ManagedCommandConfig
  /** Keys this reader does not use, reported so nothing is dropped quietly. */
  otherKeys: string[]
  ignoredKeys: string[]
}

export type CommandReading =
  | { state: "effective"; reading: EffectiveCommandConfig }
  | { state: "invalid"; path: string; reason: string }

const commandReadingOf = (document: DocumentReading): CommandReading => {
  if (document.state === "invalid") return { state: "invalid", path: document.path, reason: document.reason }
  const source = document.reading
  const file = source.path
  const otherKeys = otherKeysOf(source.document, COMMANDS_KEY)
  const commands = source.document[COMMANDS_KEY]
  if (commands === undefined || commands === null)
    return { state: "effective", reading: { path: file, source: source.source, config: { ...DEFAULT_COMMAND_CONFIG }, otherKeys, ignoredKeys: [] } }
  if (!isRecord(commands))
    return { state: "invalid", path: file, reason: `commands must be a JSON object, not ${Array.isArray(commands) ? "an array" : String(commands)}` }
  const given = commands as Record<string, unknown>
  const invalid = validateCommands(given, file)
  if (invalid) return { state: "invalid", path: file, reason: invalid.reason }
  const ignoredKeys = Object.keys(given).filter((key) => !(NUMERIC_KEYS as readonly string[]).includes(key) && !(ENUM_KEYS as readonly string[]).includes(key) && !(key in FIXED) && key !== "experimentalConcurrency" && key !== "synchronousWait" && key !== "pollingBackoff")
  const config: ManagedCommandConfig = { ...DEFAULT_COMMAND_CONFIG }
  for (const key of NUMERIC_KEYS) {
    if (given[key] === undefined) continue
    config[key] = given[key] as number
  }
  if (given.mutationConcurrency !== undefined) config.mutationConcurrency = given.mutationConcurrency as MutationConcurrency
  if (given.nativeToolPreference !== undefined) config.nativeToolPreference = given.nativeToolPreference as NativeToolPreference
  if (given.terminalPresentation !== undefined) config.terminalPresentation = given.terminalPresentation as "tools_terminal" | "session_terminal" | "none"
  if (given.recovery !== undefined) config.recovery = given.recovery as "host_restart_lost" | "session_reconnect"
  if (given.experimentalConcurrency !== undefined) config.experimentalConcurrency = given.experimentalConcurrency as boolean
  if (isRecord(given.synchronousWait)) {
    const sw = given.synchronousWait as Record<string, unknown>
    if (typeof sw.allowanceMs === "number" && Number.isSafeInteger(sw.allowanceMs)) config.synchronousWait = { ...config.synchronousWait, allowanceMs: sw.allowanceMs }
    if (typeof sw.enforce === "boolean") config.synchronousWait = { ...config.synchronousWait, enforce: sw.enforce }
  }
  if (isRecord(given.pollingBackoff)) {
    const pb = given.pollingBackoff as Record<string, unknown>
    if (typeof pb.initialMs === "number" && Number.isSafeInteger(pb.initialMs)) config.pollingBackoff = { ...config.pollingBackoff, initialMs: pb.initialMs }
    if (typeof pb.multiplier === "number" && Number.isSafeInteger(pb.multiplier)) config.pollingBackoff = { ...config.pollingBackoff, multiplier: pb.multiplier }
    if (typeof pb.maxMs === "number" && Number.isSafeInteger(pb.maxMs)) config.pollingBackoff = { ...config.pollingBackoff, maxMs: pb.maxMs }
    if (typeof pb.enforced === "boolean") config.pollingBackoff = { ...config.pollingBackoff, enforced: pb.enforced }
  }
  return { state: "effective", reading: { path: file, source: source.source, config, otherKeys, ignoredKeys } }
}

/** Reads the file as it stands. A corrupt file is reported, not worked around. */
export const readCommandConfig = async (projectHome: string): Promise<CommandReading> =>
  commandReadingOf(await readProjectConfigDocument(projectHome))

/**
 * Safe reload: the file is read again only when it has changed on disk, so a new setting takes effect at
 * the next operation without a restart. The stamp cache is the shared one; what this source answers with
 * is commands' own reading.
 */
export interface CommandConfigSource {
  effective(): Promise<CommandReading>
  /** What this source last answered with, for diagnostics. */
  last(): CommandReading | undefined
}

export const createCommandConfigSource = (projectHome: string): CommandConfigSource => {
  const documents = createDocumentSource(projectHome)
  let last: CommandReading | undefined
  let lastDocument: DocumentReading | undefined
  return {
    effective: async () => {
      const document = await documents.effective()
      // A file that did not change answers with the same reading, exactly as before the parser was shared.
      if (last && lastDocument === document) return last
      const reading = commandReadingOf(document)
      last = reading
      lastDocument = document
      return reading
    },
    last: () => last
  }
}

/**
 * What concurrency is actually in force for one project. A configured session count above one does not
 * open more sessions while experimental concurrency is off: the documented default is one session, and
 * four when experimental concurrency is enabled. This reports the reading as it stands, never a value
 * the file did not give.
 */
export interface EffectiveSessionLimits {
  experimentalConcurrency: boolean
  /** How many sessions this configuration may run at once, as the plan freezes it. */
  concurrentSessions: number
  defaultSessionCount: number
  experimentalMaxConcurrentSessions: number
  /** A configured value that the reading cannot act on, reported rather than applied. */
  ineffective: string[]
  basis: string
}

export const effectiveSessionLimits = (reading: EffectiveCommandConfig): EffectiveSessionLimits => {
  const config = reading.config
  if (!config.experimentalConcurrency) {
    const ineffective = config.maxConcurrentSessions > MANAGED_COMMAND_DEFAULTS.defaultSessionCount
      ? [`commands.maxConcurrentSessions ${config.maxConcurrentSessions} cannot open more than one session while experimentalConcurrency is false`]
      : []
    return {
      experimentalConcurrency: false,
      concurrentSessions: MANAGED_COMMAND_DEFAULTS.defaultSessionCount,
      defaultSessionCount: MANAGED_COMMAND_DEFAULTS.defaultSessionCount,
      experimentalMaxConcurrentSessions: MANAGED_COMMAND_DEFAULTS.experimentalMaxConcurrentSessions,
      ineffective,
      basis: "single session; experimental concurrency is off"
    }
  }
  return {
    experimentalConcurrency: true,
    concurrentSessions: config.maxConcurrentSessions,
    defaultSessionCount: MANAGED_COMMAND_DEFAULTS.defaultSessionCount,
    experimentalMaxConcurrentSessions: MANAGED_COMMAND_DEFAULTS.experimentalMaxConcurrentSessions,
    ineffective: [],
    basis: `experimental concurrency is on; ${config.maxConcurrentSessions} sessions at once (documented default ${MANAGED_COMMAND_DEFAULTS.experimentalMaxConcurrentSessions})`
  }
}

/** The three durations as they were read: independent, never derived from one another. */
export const independentTimeouts = (config: ManagedCommandConfig) => ({
  executionTimeoutMs: config.executionTimeoutMs,
  toolCallWaitMs: config.toolCallWaitMs,
  hostWaitTimeoutMs: config.hostWaitTimeoutMs
})

/** What a reader is using, in the words a diagnostic or a test prints. */
export const describeCommandConfig = (reading: CommandReading): string => {
  if (reading.state === "invalid") return `${reading.path}: ${reading.reason}`
  const config = reading.reading.config
  const lines = [
    `${reading.reading.path} (${reading.reading.source}):`,
    `sessions=${effectiveSessionLimits(reading.reading).concurrentSessions}`,
    `maxSessionsPerProject=${config.maxSessionsPerProject}`,
    `maxSessionsPerConversation=${config.maxSessionsPerConversation}`,
    `executionsPerProject=${config.maxConcurrentExecutionsPerProject}`,
    `captureBytes=${config.maxOutputCaptureBytesPerExecution}`,
    `previewChars=${config.maxOutputPreviewChars}`,
    `executionTimeoutMs=${config.executionTimeoutMs}`,
    `toolCallWaitMs=${config.toolCallWaitMs}`,
    `hostWaitTimeoutMs=${config.hostWaitTimeoutMs}`,
    `mutationConcurrency=${config.mutationConcurrency}`,
    `nativeToolPreference=${config.nativeToolPreference}`,
    `terminalPresentation=${config.terminalPresentation}`,
    `recovery=${config.recovery}`,    `synchronousWait=${JSON.stringify(config.synchronousWait)}`,    `pollingBackoff=${JSON.stringify(config.pollingBackoff)}`
  ]
  const ineffective = effectiveSessionLimits(reading.reading).ineffective
  if (ineffective.length > 0) lines.push(`ineffective: ${ineffective.join("; ")}`)
  if (reading.reading.ignoredKeys.length > 0) lines.push(`read but not used: ${reading.reading.ignoredKeys.join(", ")}`)
  if (reading.reading.otherKeys.length > 0) lines.push(`sections not read here: ${reading.reading.otherKeys.join(", ")}`)
  return lines.join(", ")
}
