/**
 * Native engine settings resolution, independent of VS Code.
 *
 * The settings types, defaults, executable discovery and resolution live here
 * so they are reusable outside the extension host (standalone verification,
 * tooling). The VS Code-bound reading wrapper lives in
 * src/extension/native-engine/engine-settings.ts and is the single configuration
 * authority for the moriarty.nativeEngine.* namespace: every consumer reads
 * through it, so no second place interprets these settings.
 *
 * Discovery is deliberate: the configured path wins, and otherwise the
 * development build under engine/build is located by walking outward from the
 * extension installation and from the working directory. A path that cannot be
 * found is reported as absent rather than guessed or fabricated.
 */

import fs from "node:fs"
import path from "node:path"

export const DEFAULT_NATIVE_ENGINE_HOST = "127.0.0.1"
export const DEFAULT_NATIVE_ENGINE_PORT = 1701

/**
 * The explicitly configured remote execution authorization policy for engine-originated
 * bridged execution (Week52 Assignment 5, D8). "refuse" authorizes nothing and is the
 * default; "allow" authorizes bridged execution against the participant's own workspace.
 * An unrecognized value is reported as the default rather than guessed into a policy.
 */
export type RemoteExecutionAuthorizationPolicy = "refuse" | "allow"

export const DEFAULT_REMOTE_EXECUTION_AUTHORIZATION: RemoteExecutionAuthorizationPolicy = "refuse"

export const REMOTE_EXECUTION_AUTHORIZATION_POLICIES: readonly RemoteExecutionAuthorizationPolicy[] =
  ["refuse", "allow"]

/** Whether a configured value names an actual remote execution authorization policy. */
export const isRemoteExecutionAuthorizationPolicy = (value: unknown): value is RemoteExecutionAuthorizationPolicy =>
  typeof value === "string" && (REMOTE_EXECUTION_AUTHORIZATION_POLICIES as readonly string[]).includes(value)

export interface NativeEngineSettings {
  /** Master enable/disable. Opt-in during development: defaults to false. */
  enabled: boolean
  /** Launch (managed) or connect (external) automatically at activation. */
  autoStart: boolean
  /** Whether this extension instance owns the engine subprocess. */
  manageEngine: boolean
  /** Connection endpoint host. */
  host: string
  /** Connection endpoint port. */
  port: number
  /** The resolved engine executable path, explicit or discovered. Null when none exists. */
  executablePath: string | null
  /** True when the path came from configuration rather than discovery. */
  executableConfigured: boolean
  /** Explicitly selected engine configuration file, passed to the engine. */
  configFile: string
  /** Expose the existing extension tool inventory to the engine. */
  exposeExtensionTools: boolean
  /**
   * The explicitly configured persistent authorization policy for engine-originated
   * bridged execution. Availability of a capability is distinct from authorization to
   * execute it; this setting is the authority for the latter and nothing else infers it.
   */
  remoteExecutionAuthorization: RemoteExecutionAuthorizationPolicy
}

/** The reading surface resolveNativeEngineSettings consumes. */
export interface NativeEngineConfigurationReader {
  get<T>(key: string, defaultValue: T): T
}

const EXECUTABLE_NAME = "moriarty-engine"

const isExecutableFile = (candidate: string): boolean => {
  try {
    if (!fs.statSync(candidate).isFile()) return false
    fs.accessSync(candidate, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locate the native development executable when configuration names none.
 * Discovery walks outward from the extension installation: in a development
 * checkout that is the repository root, so the build under engine/build is
 * found; in an installation without the engine subproject the build is absent
 * and reported as such. Discovery deliberately does not consider the working
 * directory, so an instance never resolves another worktree's build by
 * accident. Nothing is fabricated: an absent build is reported as absent.
 */
export const discoverEngineExecutable = (extensionPath: string): string | null => {
  let directory = extensionPath

  for (let depth = 0; depth < 6; ++depth) {
    const candidate = path.join(directory, "engine", "build", EXECUTABLE_NAME)
    if (isExecutableFile(candidate)) return candidate

    const parent = path.dirname(directory)
    if (parent === directory) break
    directory = parent
  }

  return null
}

/** Resolve every moriarty.nativeEngine.* setting from a configuration reader. */
export const resolveNativeEngineSettings = (
  configuration: NativeEngineConfigurationReader,
  extensionPath: string
): NativeEngineSettings => {
  const configuredPath = configuration.get<string>("executablePath", "")?.trim() ?? ""
  const executableConfigured = configuredPath.length > 0

  return {
    enabled: configuration.get<boolean>("enabled", false),
    autoStart: configuration.get<boolean>("autoStart", false),
    manageEngine: configuration.get<boolean>("manageEngine", true),
    host: configuration.get<string>("host", DEFAULT_NATIVE_ENGINE_HOST) || DEFAULT_NATIVE_ENGINE_HOST,
    port: configuration.get<number>("port", DEFAULT_NATIVE_ENGINE_PORT),
    executablePath: executableConfigured ? configuredPath : discoverEngineExecutable(extensionPath),
    executableConfigured,
    configFile: configuration.get<string>("configFile", "")?.trim() ?? "",
    exposeExtensionTools: configuration.get<boolean>("exposeExtensionTools", true),
    // The configured policy is read so an unrecognized value is reported as the default
    // rather than coerced into an authorization that was never configured.
    remoteExecutionAuthorization: (() => {
      const configured = configuration.get<string>("remoteExecutionAuthorization", DEFAULT_REMOTE_EXECUTION_AUTHORIZATION)
      return isRemoteExecutionAuthorizationPolicy(configured) ? configured : DEFAULT_REMOTE_EXECUTION_AUTHORIZATION
    })()
  }
}