/**
 * The role settings that remain after the retired Feedback provider subsystem:
 * the Prompt Compiler (explicit draft rewriting) and the shared Intent
 * provider-selection helpers the Providers UI uses.
 *
 * `chatToolsIntentCompilerMode` is intentionally never read: the compiler only
 * runs when the user asks for it, so no old value can make it run automatically.
 */

export const TOOL_REQUEST_TRACE_KEY = "toolTrace.fullRequests"
export const PROMPT_COMPILER_ENABLED_KEY = "promptCompiler.enabled"
export const PROMPT_COMPILER_PROVIDER_KEY = "promptCompiler.provider"
export const PROMPT_COMPILER_MODEL_KEY = "promptCompiler.model"
export const PROMPT_COMPILER_MAX_TURNS_KEY = "promptCompiler.maxTurns"
export const PROMPT_COMPILER_TRACE_KEY = "promptCompiler.trace"
export const PROMPT_COMPILER_INSTRUCTIONS_MODE_KEY = "promptCompiler.baseInstructionsMode"
export const PROMPT_COMPILER_INSTRUCTIONS_FILE_KEY = "promptCompiler.baseInstructionsFile"

/** Each current Prompt Compiler key and the legacy Intent key it replaces. */
export const LEGACY_SETTING_KEYS: Record<string, readonly string[]> = {
  [PROMPT_COMPILER_ENABLED_KEY]: ["chatToolsIntentCompilerEnabled"],
  [PROMPT_COMPILER_MAX_TURNS_KEY]: ["chatToolsIntentCompilerMaxTurns", "chatToolsIntentCompilerMaxLevels"],
  [PROMPT_COMPILER_TRACE_KEY]: ["chatToolsIntentCompilerTrace"],
  [PROMPT_COMPILER_INSTRUCTIONS_MODE_KEY]: ["intentBaseInstructionsMode"],
  [PROMPT_COMPILER_INSTRUCTIONS_FILE_KEY]: ["intentBaseInstructionsFile"]
}

/** Never read or migrated: automatic compilation is no longer supported. */
export const RETIRED_SETTING_KEYS = ["chatToolsIntentCompilerMode"] as const

export type SettingScope = "global" | "workspace" | "workspaceFolder"

export interface SettingInspection<T> {
  globalValue?: T
  workspaceValue?: T
  workspaceFolderValue?: T
}

/** The reader contract the settings helpers use, so a test can substitute it. */
export interface ConfigurationReader {
  get<T>(key: string): T | undefined
  inspect<T>(key: string): SettingInspection<T> | undefined
}

const SCOPES: Array<[SettingScope, keyof SettingInspection<unknown>]> = [
  ["workspaceFolder", "workspaceFolderValue"],
  ["workspace", "workspaceValue"],
  ["global", "globalValue"]
]

/** The user-set value of `key` at its most specific scope; defaults are not copied. */
export const explicitSetting = <T>(config: ConfigurationReader, key: string): T | undefined => {
  const inspection = config.inspect<T>(key)
  if (!inspection) return undefined
  for (const [, field] of SCOPES) {
    const value = inspection[field] as T | undefined
    if (value !== undefined) return value
  }
  return undefined
}

export const readSettingWithLegacy = (config: ConfigurationReader, key: string): unknown => {
  const legacy = LEGACY_SETTING_KEYS[key]
  if (!legacy) return config.get<unknown>(key)
  for (const candidate of [key, ...legacy]) {
    const value = explicitSetting<unknown>(config, candidate)
    if (value !== undefined) return value
  }
  return config.get<unknown>(key)
}

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean"
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

/** Opt-in explicit draft rewriting; it never runs on its own. */
export const isPromptCompilerEnabled = (config: ConfigurationReader): boolean =>
  readSettingWithLegacy(config, PROMPT_COMPILER_ENABLED_KEY) === true

export const promptCompilerMaxTurns = (config: ConfigurationReader, fallback: number): number => {
  const value = readSettingWithLegacy(config, PROMPT_COMPILER_MAX_TURNS_KEY)
  return isFiniteNumber(value) ? Math.min(10, Math.max(0, Math.round(value))) : fallback
}

export const isPromptCompilerTraceEnabled = (config: ConfigurationReader): boolean => {
  const value = readSettingWithLegacy(config, PROMPT_COMPILER_TRACE_KEY)
  return isBoolean(value) && value
}

export const isToolRequestTraceEnabled = (config: ConfigurationReader): boolean => {
  const value = readSettingWithLegacy(config, TOOL_REQUEST_TRACE_KEY)
  return isBoolean(value) && value
}


/** The role selection the Providers UI resolves an Intent provider from. */
export interface RoleSelection {
  /** Provider ID or label; empty selects the role's default provider. */
  provider: string
  /** Overrides the provider's model; empty keeps it. */
  model: string
}

export const promptCompilerProviderSelection = (config: ConfigurationReader): RoleSelection => ({
  provider: (config.get<string>(PROMPT_COMPILER_PROVIDER_KEY) ?? "").trim(),
  model: (config.get<string>(PROMPT_COMPILER_MODEL_KEY) ?? "").trim()
})

export const promptCompilerInstructionsMode = (config: ConfigurationReader): unknown =>
  readSettingWithLegacy(config, PROMPT_COMPILER_INSTRUCTIONS_MODE_KEY) ?? "default"

export const promptCompilerInstructionsFile = (config: ConfigurationReader): string | undefined => {
  const value = readSettingWithLegacy(config, PROMPT_COMPILER_INSTRUCTIONS_FILE_KEY)
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/** Where a role's provider is looked up: by ID first, then by label. */
export const findProviderBySelection = <P extends { id: string; label: string }>(
  providers: Iterable<P>,
  selection: string
): P | undefined => {
  const wanted = selection.trim()
  if (!wanted) return undefined
  const list = [...providers]
  return list.find((provider) => provider.id === wanted) ??
    list.find((provider) => provider.label.trim().toLowerCase() === wanted.toLowerCase())
}

export interface SettingMigration {
  key: string
  value: unknown
  scope: SettingScope
  from: string
}

/**
 * Copies legacy Intent settings to the Prompt Compiler keys once, at the scope they
 * were set. Folder-scoped values are left in place; defaults are never copied, so
 * new users get the current default (Prompt Compiler off). The retired Feedback
 * subsystem is not migrated here — its stored settings are cleaned by the one-way
 * migration instead.
 */
export const planSettingMigrations = (config: ConfigurationReader): SettingMigration[] => {
  const migrations: SettingMigration[] = []
  for (const [key, legacyKeys] of Object.entries(LEGACY_SETTING_KEYS)) {
    for (const [scope, field] of SCOPES) {
      if (explicitSetting<unknown>(config, key) !== undefined) continue
      for (const legacy of legacyKeys) {
        const value = explicitSetting<unknown>(config, legacy)
        if (value === undefined) continue
        migrations.push({ key, value, scope, from: legacy })
        break
      }
    }
  }
  return migrations
}
