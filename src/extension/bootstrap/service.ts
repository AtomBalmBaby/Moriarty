/**
 * Bootstrap: a small, self-contained extension-lifecycle utility. Plain Node, no VS Code:
 * the host editor's installation and reload commands, the persistent state store and the
 * scheduling of the reload all come in as options, so the same service runs in the
 * extension and in a headless test.
 *
 * Responsibilities, kept strictly separate:
 * - `install` places a local VSIX package into the current editor instance's extension
 *   environment through the host's native installer. Any valid VSIX, including one with
 *   the same version number as an already installed extension.
 * - `enable`/`disable` arm or clear the pending one-shot continuation of the originating
 *   conversation, persisted in the host's state store so it survives extension-host
 *   termination, editor reload and replacement of the installed extension.
 * - `reload` invokes the host's native Developer: Reload Window operation, after the
 *   pending continuation state is already durable.
 * - Hashes identify the Moriarty extension itself: the running hash is computed once at
 *   activation from the running extension's directory and retained in memory for the
 *   lifetime of the host; the installed hash is recomputed on demand from the directory
 *   the host currently installs into, including a replacement placed in a different
 *   directory. The hash walks files in deterministic order and hashes content only: no
 *   timestamps, no absolute paths, no dependence on directory enumeration order.
 */
import { createHash } from "node:crypto"
import { existsSync, readdirSync, promises as fs } from "node:fs"
import path from "node:path"

/** The persistent key holding this instance's pending one-shot continuation. */
export const BOOTSTRAP_PENDING_STORAGE_KEY = "moriarty.bootstrap.pending"

/** The continuation message used when none was armed. */
export const DEFAULT_CONTINUATION_MESSAGE = "We're back."
/** The availability setting's declared key. It belongs to the `moriarty` section, so it is
 * read against the root configuration; the extension's own `moriarty` section never holds it. */
export const BOOTSTRAP_ENABLED_SETTING = "moriarty.bootstrap.enabled"

/** A configuration reader mirroring the editor's `getConfiguration(section).get(key, fallback)`. */
export interface BootstrapSettingsReader
{
  get(section: string, key: string, fallback: boolean): boolean
}

/** Whether Bootstrap is available: the setting is read from the root configuration. */
export const bootstrapEnabled = (reader: BootstrapSettingsReader): boolean =>
  reader.get("", BOOTSTRAP_ENABLED_SETTING, false)

export interface BootstrapPendingRecord {
  /** The conversation the continuation resumes. */
  conversationId: string
  /** The operation identity the continuation belongs to, when one was active. */
  operationId?: string
  /** The continuation message; absent means the default is used. */
  message?: string
  /** Unix ms when the continuation was armed. */
  armedAt: number
}

/** The persistent store the pending record lives in: the host's Memento, per editor instance. */
export interface BootstrapStateStore {
  get<T>(key: string): T | undefined
  update<T>(key: string, value: T | undefined): Promise<void>
}

export interface BootstrapServiceOptions {
  /** The directory of the extension this host loaded. */
  extensionPath: string
  /** The extension identifier, e.g. `vandebelt.moriarty`. */
  extensionId: string
  /** The persistent store for the pending continuation, per editor instance. */
  state: BootstrapStateStore
  /** The host's native VSIX installation command. */
  installVsix: (pathname: string) => Promise<void>
  /** The host's native Developer: Reload Window operation. */
  reloadWindow: () => Promise<void>
  /** Persists the accumulated conversation before the reload command runs, awaited before
   * `reloadWindow`, so activity since the last user message survives the reload. Injected in tests. */
  persistBeforeReload?: () => Promise<void>
  /** Where the host keeps installed extensions; defaults to the parent of `extensionPath`. */
  extensionsRoot?: string
  /** Delayed scheduling, defaulting to `setTimeout`; injected in tests. */
  schedule?: (fn: () => void, delayMs: number) => unknown
  /** Clock for `armedAt`, injected in tests. */
  now?: () => number
}

export interface BootstrapInstallResult {
  ok: boolean
  result?: { installed: true; pathname: string }
  error?: { code: string; message: string; field?: string; retryable: boolean }
}

/**
 * One deterministic installation identity: every file under the directory, walked in
 * sorted relative-path order, hashed by relative path and content. Identical installed
 * contents produce identical hashes regardless of enumeration order, timestamps or
 * where the directory lives.
 */
export const hashExtensionDirectory = async (directory: string): Promise<string> => {
  const files: string[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), relative)
      else if (entry.isFile()) files.push(relative)
    }
  }
  await walk(directory, "")
  files.sort()
  const hash = createHash("sha256")
  for (const relative of files) {
    hash.update(relative)
    hash.update("\u0000")
    hash.update(await fs.readFile(path.join(directory, relative)))
    hash.update("\u0000")
  }
  return hash.digest("hex")
}

/** Version segments of an installation directory name, after the identifier prefix. */
const versionOf = (name: string, prefix: string): string => name.slice(prefix.length)

/** Descending version comparison, then descending lexicographic tiebreak: fully deterministic. */
const compareInstallations = (left: string, right: string, prefix: string): number => {
  const a = versionOf(left, prefix).split(".")
  const b = versionOf(right, prefix).split(".")
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const xa = a[index] ?? ""
    const xb = b[index] ?? ""
    if (/^\d+$/.test(xa) && /^\d+$/.test(xb) && xa !== xb) return Number(xb) - Number(xa)
    if (xa !== xb) return xb < xa ? -1 : 1
  }
  return left < right ? 1 : left > right ? -1 : 0
}

/**
 * The directory the host currently installs this extension into. The highest-version
 * installation directory for the identifier is what the host loads next; when no
 * matching installation exists (a development host, for instance), the running
 * directory itself is the installation.
 */
export const installedExtensionDirectory = (options: Pick<BootstrapServiceOptions, "extensionPath" | "extensionId" | "extensionsRoot">): string => {
  const root = options.extensionsRoot ?? path.dirname(options.extensionPath)
  const prefix = `${options.extensionId}-`
  let candidates: string[] = []
  try {
    candidates = readdirSync(root).filter((name) => name.startsWith(prefix))
  } catch {
    return options.extensionPath
  }
  if (!candidates.length) return options.extensionPath
  candidates.sort((left, right) => compareInstallations(left, right, prefix))
  return path.join(root, candidates[0])
}

export class BootstrapService {
  private readonly runningHashPromise: Promise<string>
  private readonly options: BootstrapServiceOptions

  constructor(options: BootstrapServiceOptions) {
    this.options = options
    // The running hash is computed once, at activation, and retained for the host's lifetime.
    this.runningHashPromise = hashExtensionDirectory(options.extensionPath)
  }

  /** The hash of the extension as this host loaded it; unchanged until the next activation. */
  get runningHash(): Promise<string> {
    return this.runningHashPromise
  }

  /** The hash of the extension the host currently installs, recomputed on demand. */
  async installedHash(): Promise<string> {
    return hashExtensionDirectory(installedExtensionDirectory(this.options))
  }

  /** The concise observation `bootstrap.query()` reports. */
  async status(): Promise<{ runningHash: string; installedHash: string; matches: boolean; pending: boolean; message?: string }> {
    const [runningHash, installedHash] = await Promise.all([this.runningHashPromise, this.installedHash()])
    const pending = this.pending()
    return {
      runningHash,
      installedHash,
      matches: runningHash === installedHash,
      pending: pending !== undefined,
      ...(pending?.message !== undefined ? { message: pending.message } : {})
    }
  }

  /** The pending one-shot continuation for this instance, if armed. */
  pending(): BootstrapPendingRecord | undefined {
    return this.options.state.get<BootstrapPendingRecord>(BOOTSTRAP_PENDING_STORAGE_KEY)
  }

  /** Arms the persistent one-shot continuation. Does not initiate a reload. */
  async arm(record: { conversationId: string; operationId?: string; message?: string }): Promise<BootstrapPendingRecord> {
    const armed: BootstrapPendingRecord = {
      conversationId: record.conversationId,
      ...(record.operationId !== undefined ? { operationId: record.operationId } : {}),
      ...(record.message !== undefined ? { message: record.message } : {}),
      armedAt: (this.options.now ?? Date.now)()
    }
    await this.options.state.update(BOOTSTRAP_PENDING_STORAGE_KEY, armed)
    return armed
  }

  /** Clears the pending one-shot continuation, independently of the availability setting.
   * Reports whether a record was there to clear; nothing is pending afterwards. */
  async cancel(): Promise<{ cleared: boolean }> {
    const had = this.pending() !== undefined
    await this.options.state.update(BOOTSTRAP_PENDING_STORAGE_KEY, undefined)
    return { cleared: had }
  }

  /** Reads the pending record and persistently clears it, before any inference starts. */
  async takePending(): Promise<BootstrapPendingRecord | undefined> {
    const pending = this.pending()
    if (pending === undefined) return undefined
    await this.options.state.update(BOOTSTRAP_PENDING_STORAGE_KEY, undefined)
    return pending
  }

  /** Installs a local VSIX package through the host's native installer. */
  async install(pathname: string): Promise<BootstrapInstallResult> {
    if (typeof pathname !== "string" || !pathname.trim())
      return { ok: false, error: { code: "MISSING_ARGUMENT", message: "install needs a pathname", field: "pathname", retryable: true } }
    const file = pathname.trim()
    if (!file.toLowerCase().endsWith(".vsix"))
      return { ok: false, error: { code: "INVALID_ARGUMENT", message: "install needs the pathname of a .vsix package", field: "pathname", retryable: true } }
    if (!existsSync(file))
      return { ok: false, error: { code: "MISSING_FILE", message: `no VSIX package at ${file}`, field: "pathname", retryable: false } }
    await this.options.installVsix(file)
    return { ok: true, result: { installed: true, pathname: file } }
  }

  /**
   * Invokes the host's native reload. The delay lets the calling tool return its result
   * before the window restarts; the pending continuation state is already durable by
   * the time the reload command runs. The accumulated conversation is persisted through
   * the established save routine before the reload command runs, so activity gathered
   * since the last user message survives the reload; the save initiates no inference and
   * creates no artificial user turn, and leaves the pending continuation intact.
   */
  async reload(delayMs = 0): Promise<{ invoked: true }> {
    if (delayMs > 0)
      await new Promise<void>((resolve) => {
        (this.options.schedule ?? ((fn, ms) => setTimeout(fn, ms)))(resolve, delayMs)
      })
    await this.options.persistBeforeReload?.()
    await this.options.reloadWindow()
    return { invoked: true }
  }
}

/** The runtime service for the current extension host, set once at activation. */
let activeRuntime: BootstrapService | undefined

export const setBootstrapRuntime = (service: BootstrapService | undefined): void => {
  activeRuntime = service
}

export const getBootstrapRuntime = (): BootstrapService | undefined => activeRuntime