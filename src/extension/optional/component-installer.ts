import { spawn } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"

import { logger } from "../../common/logger"

export const COPILOT_SDK_VERSION = "2.0.8"

export type OptionalComponentState =
  | "missing"
  | "installing"
  | "updating"
  | "uninstalling"
  | "installed"
  | "error"

export interface OptionalComponentStatus {
  component: "copilot-sdk"
  state: OptionalComponentState
  pinnedVersion: string
  installed: boolean
  installedVersion?: string
  progress?: number
  phase?: string
  message?: string
  repairable?: boolean
  directory: string
}

export interface OptionalComponentSnapshot {
  component: "copilot-sdk"
  state: OptionalComponentState
  installedVersion?: string
  progress?: number
  phase?: string
  message?: string
}

const persistentRoot = (): string => 
{
  if (process.platform === "linux") 
{
    const data = process.env.XDG_DATA_HOME?.trim()
    return path.join(data || path.join(os.homedir(), ".local", "share"), "moriarty")
  }
  if (process.platform === "darwin") 
{
    return path.join(os.homedir(), "Library", "Application Support", "Moriarty")
  }
  if (process.platform === "win32") 
{
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Moriarty")
  }
  return path.join(os.homedir(), ".moriarty")
}

export const copilotSdkInstallRoot = (): string =>
  path.join(persistentRoot(), "optional-components", "copilot-sdk")

const statusFile = (root: string) => path.join(root, "status.json")
const lockFile = (root: string) => path.join(root, "install.lock")
const installDirectory = (root: string) => path.join(root, "package")

const readStatus = (root: string): OptionalComponentSnapshot | undefined => 
{
  try 
{
    return JSON.parse(fs.readFileSync(statusFile(root), "utf8")) as OptionalComponentSnapshot
  }
 catch 
{
    return undefined
  }
}

const writeStatus = (root: string, snapshot: OptionalComponentSnapshot): void => 
{
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(statusFile(root), JSON.stringify(snapshot, null, 2), { mode: 0o600 })
}

const npmExecutable = (): string | undefined => 
{
  for (const candidate of [
    process.env.npm_execpath,
    "/usr/bin/npm",
    "/usr/local/bin/npm",
    "/opt/homebrew/bin/npm",
    "C:\\\\Program Files\\\\nodejs\\\\npm.cmd",
    "C:\\\\Program Files (x86)\\\\nodejs\\\\npm.cmd"
  ]) 
{
    if (!candidate) continue
    if (candidate.includes("npm-cli.js") || candidate.endsWith(".js")) 
{
      if (fs.existsSync(candidate)) return candidate
    }
 else if (fs.existsSync(candidate) || candidate === "npm") return candidate
  }
  return process.env.PATH?.split(path.delimiter).some((entry) =>
    fs.existsSync(path.join(entry, process.platform === "win32" ? "npm.cmd" : "npm"))
  ) ? (process.platform === "win32" ? "npm.cmd" : "npm") : undefined
}

const npmArgs = (npmExecutablePath: string, args: string[]): { command: string; args: string[] } => 
{
  if (npmExecutablePath.includes("npm-cli.js") || npmExecutablePath.endsWith(".js")) 
{
    return { command: process.execPath, args: [npmExecutablePath, ...args] }
  }
  return { command: npmExecutablePath, args }
}

const acquireLock = (root: string): (() => void) | undefined => 
{
  fs.mkdirSync(root, { recursive: true })
  try 
{
    const handle = fs.openSync(lockFile(root), "wx")
    fs.writeSync(handle, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    fs.closeSync(handle)
    return () => 
{
      try 
{
        fs.unlinkSync(lockFile(root))
      }
 catch 
{
        // Lock is already gone.
      }
    }
  }
 catch (error) 
{
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    try 
{
      const lock = JSON.parse(fs.readFileSync(lockFile(root), "utf8")) as { pid?: number }
      if (lock.pid) 
{
        try 
{
          process.kill(lock.pid, 0)
          return undefined
        }
 catch 
{
          fs.unlinkSync(lockFile(root))
          return acquireLock(root)
        }
      }
    }
 catch 
{
      return undefined
    }
    return undefined
  }
}

const runNpm = (
  executable: string,
  args: string[],
  onOutput: (text: string) => void
): Promise<void> => new Promise((resolve, reject) => 
{
  const resolved = npmArgs(executable, args)
  const child = spawn(resolved.command, resolved.args, {
    cwd: path.dirname(resolved.args[resolved.args.indexOf("--prefix") + 1] || copilotSdkInstallRoot()),
    env: process.env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  })
  let stderr = ""
  child.stdout?.on("data", (chunk) => 
{
    const text = chunk.toString()
    onOutput(text)
  })
  child.stderr?.on("data", (chunk) => 
{
    const text = chunk.toString()
    stderr += text
    onOutput(text)
  })
  child.on("error", reject)
  child.on("exit", (code, signal) => 
{
    if (code === 0) resolve()
    else reject(new Error(
      `npm exited ${signal ? `with signal ${signal}` : `with code ${code ?? "unknown"}`}` +
      (stderr.trim() ? `: ${stderr.trim().slice(0, 800)}` : "")
    ))
  })
})

export const detectLinuxLibc = (): "glibc" | "musl" | "unknown" => 
{
  if (fs.existsSync("/etc/alpine-release")) return "musl"
  try 
{
    const muslLoader = fs.readdirSync("/lib")
      .some((entry) => entry.startsWith("ld-musl-"))
    if (muslLoader) return "musl"
  }
 catch 
{
    // The runtime may not expose /lib.
  }
  const report = process.report?.getReport?.() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined
  if (report?.header?.glibcVersionRuntime) return "glibc"
  if (process.env.npm_config_libc === "musl") return "musl"
  if (process.env.npm_config_libc === "glibc") return "glibc"
  return "unknown"
}

export const platformPackageName = (): string | undefined => 
{
  if (process.platform === "linux") 
{
    const libc = detectLinuxLibc()
    if (process.arch === "arm64") 
{
      return libc === "musl"
        ? "@microsoft/copilot-sdk-linuxmusl-arm64"
        : "@microsoft/copilot-sdk-linux-arm64"
    }
    if (process.arch === "x64") 
{
      return libc === "musl"
        ? "@microsoft/copilot-sdk-linuxmusl-x64"
        : "@microsoft/copilot-sdk-linux-x64"
    }
  }
  if (process.platform === "darwin") 
{
    return process.arch === "arm64"
      ? "@microsoft/copilot-sdk-darwin-arm64"
      : "@microsoft/copilot-sdk-darwin-x64"
  }
  if (process.platform === "win32") 
{
    return process.arch === "arm64"
      ? "@microsoft/copilot-sdk-win32-arm64"
      : "@microsoft/copilot-sdk-win32-x64"
  }
  return undefined
}

export const copilotRuntimePlatform = (): string | undefined => 
{
  const packageName = platformPackageName()
  if (!packageName) return undefined
  if (packageName === "@microsoft/copilot-sdk-linux-x64") return "linux-x64"
  if (packageName === "@microsoft/copilot-sdk-linux-arm64") return "linux-arm64"
  if (packageName === "@microsoft/copilot-sdk-linuxmusl-x64") return "linuxmusl-x64"
  if (packageName === "@microsoft/copilot-sdk-linuxmusl-arm64") return "linuxmusl-arm64"
  if (packageName === "@microsoft/copilot-sdk-darwin-x64") return "darwin-x64"
  if (packageName === "@microsoft/copilot-sdk-darwin-arm64") return "darwin-arm64"
  if (packageName === "@microsoft/copilot-sdk-win32-x64") return "win32-x64"
  if (packageName === "@microsoft/copilot-sdk-win32-arm64") return "win32-arm64"
  return undefined
}

let sdkRuntimePlatformReportPatched = false

export const ensureSdkRuntimePlatformDetection = (): "glibc" | "musl" | "unknown" => 
{
  const libc = detectLinuxLibc()
  if (
    process.platform !== "linux" ||
    libc !== "glibc" ||
    !process.report ||
    typeof process.report.getReport !== "function" ||
    sdkRuntimePlatformReportPatched
  ) return libc

  const originalGetReport = process.report.getReport.bind(process.report)
  try 
{
    Object.defineProperty(process.report, "getReport", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: () => 
{
        const report = originalGetReport() as
          | { header?: { glibcVersionRuntime?: string } }
          | undefined
        if (report?.header && report.header.glibcVersionRuntime === undefined) 
{
          report.header.glibcVersionRuntime = "glibc"
        }
        return report
      }
    })
    sdkRuntimePlatformReportPatched = true
  }
 catch 
{
    return libc
  }
  return libc
}

export interface CopilotSdkEvent {
  id?: string
  data: Record<string, unknown>
}

export interface CopilotSdkPendingToolRequest {
  requestId: string
  toolCallId: string
  toolName?: string
  arguments?: unknown
}

export interface CopilotSdkUsageMetrics {
  tokenDetails?: Record<string, { tokenCount?: number } | undefined>
  aiCreditsStatus?: unknown
  totalNanoAiu?: number
  totalPremiumRequestCost?: number
  totalUserRequests?: number
  lastCallInputTokens?: number
  lastCallOutputTokens?: number
  modelMetrics?: unknown
}

export interface CopilotSdkContextInfo {
  totalTokens?: number
  limit?: number
  systemTokens?: number
  conversationTokens?: number
  toolDefinitionsTokens?: number
}

export interface CopilotSdkSessionRpc {
  tools: {
    listPendingRequests: () => Promise<{ items?: CopilotSdkPendingToolRequest[] }>
    handlePendingToolCall: (params: {
      requestId: string
      result?: unknown
      error?: string
    }) => Promise<{ success?: boolean }>
  }
  usage: {
    getMetrics: () => Promise<CopilotSdkUsageMetrics>
  }
  quota: {
    get: () => Promise<unknown>
  }
  metadata: {
    contextInfo: (params: {
      promptTokenLimit: number
      outputTokenLimit: number
      resolveOutputTokenLimit: boolean
      selectedModel: string
    }) => Promise<{ contextInfo?: CopilotSdkContextInfo }>
  }
  accounts: {
    login: {
      begin: (params: {
        kind: "gitHub"
        method: "web"
      }) => Promise<CopilotSdkLoginBegin>
      advance: (params: {
        flowId: string
        input?: "allow" | "decline"
      }) => Promise<CopilotSdkLoginAdvance>
      cancel: (params: { flowId: string }) => Promise<unknown>
    }
  }
}

export interface CopilotSdkLoginBegin {
  flowId: string
  step:
    | { kind: "open-url"; url: string }
    | { kind: "awaiting" }
}

export interface CopilotSdkLoginAdvance {
  kind: "open-url" | "awaiting" | "completed"
  step?: unknown
  result?: {
    status: "needs-plaintext-consent" | "needs-account-selection" | "completed" | "declined"
  }
}

export interface CopilotSdkSession {
  sessionId: string
  rpc: CopilotSdkSessionRpc
  on: (type: string, handler: (event: CopilotSdkEvent) => void) => () => void
  send: (options: { prompt: string }) => Promise<unknown>
  sendAndWait: (options: { prompt: string }, timeout?: number) => Promise<{
    data: { content: string }
  } | undefined>
  abort: () => Promise<void>
  disconnect: () => Promise<void>
}

export interface CopilotSdkAuthStatus {
  isAuthenticated: boolean
  authType?: string
  login?: string
  statusMessage?: string
}

export interface CopilotSdkModel {
  id: string
  name: string
  supportedContextTiers?: string[]
  billing?: {
    multiplier?: number
    discountPercent?: number
    tokenPrices?: {
      inputPrice?: number
      outputPrice?: number
      cacheReadPrice?: number
      cacheWritePrice?: number
      cacheWrite1hPrice?: number
      batchSize?: number
      longContext?: {
        inputPrice?: number
        outputPrice?: number
        cacheReadPrice?: number
        cacheWritePrice?: number
        cacheWrite1hPrice?: number
        batchSize?: number
        maxPromptTokens?: number
      }
    }
  }
  capabilities?: {
    limits?: {
      max_prompt_tokens?: number
      max_context_window_tokens?: number
      max_output_tokens?: number
    }
  }
}

export interface CopilotSdkClient {
  start: () => Promise<void>
  stop: () => Promise<Error[]>
  getAuthStatus: () => Promise<CopilotSdkAuthStatus>
  createSession: (config: unknown) => Promise<CopilotSdkSession>
  resumeSession: (sessionId: string, config: unknown) => Promise<CopilotSdkSession>
  deleteSession: (sessionId: string) => Promise<void>
  listModels: () => Promise<CopilotSdkModel[]>
  rpc: {
    models: {
      list: (params: unknown) => Promise<{ models?: CopilotSdkModel[] }>
      listTokenPriceUnits: (params: unknown) => Promise<{ units?: Array<{
        modelId: string
        unit?: "ai_credits" | "nano_aiu"
      }> }>
    }
    account: {
      getQuota: () => Promise<unknown>
    }
  }
}

export interface CopilotSdkRuntimeConnection {
  forSpawnedStdio: (options: {
    path: string
    baseDirectory: string
  }) => unknown
}

export interface LoadedCopilotSdk {
  CopilotClient: new (options: unknown) => CopilotSdkClient
  RuntimeConnection: CopilotSdkRuntimeConnection
  defineTool: (name: string, config: unknown) => unknown
  approveAll: unknown
}

export interface SharedSdkClient {
  client: CopilotSdkClient
  startPromise: Promise<void>
}

const sharedSdkClients = new Map<string, SharedSdkClient>()

export const sharedCopilotSdkClient = (
  installer: OptionalComponentInstaller
): SharedSdkClient => 
{
  const key = copilotSdkInstallRoot()
  const existing = sharedSdkClients.get(key)
  if (existing) return existing
  const sdk = installer.loadSdk()
  const shared: SharedSdkClient = {
    client: undefined as unknown as CopilotSdkClient,
    startPromise: Promise.resolve()
  }
  shared.startPromise = (async () => 
{
    const runtimePath = await installer.ensureRuntimePath()
    shared.client = new sdk.CopilotClient({
      mode: "empty",
      runtime: sdk.RuntimeConnection.forSpawnedStdio({
        path: runtimePath,
        baseDirectory: path.join(os.homedir(), ".copilot")
      })
    })
    if (!shared.client.start) throw new Error("The optional Copilot SDK client cannot start.")
    await shared.client.start()
  })()
  sharedSdkClients.set(key, shared)
  return shared
}

export class OptionalComponentInstaller 
{
  constructor(private readonly root = copilotSdkInstallRoot()) 
{}

  public async ensureRuntimePath(): Promise<string> 
{
    ensureSdkRuntimePlatformDetection()
    const verified = this.verifyInstalled()
    if (!verified) 
{
      throw new Error("The optional Copilot SDK is not installed. Install it from the Copilot provider configuration.")
    }
    const platform = copilotRuntimePlatform()
    if (!platform) 
{
      throw new Error("Moriarty could not determine the Copilot SDK runtime platform.")
    }
    const directory = installDirectory(this.root)
    const sdkRoot = path.join(directory, "node_modules", "@microsoft", "copilot-sdk")
    const runtimeArtifactsEntry = path.join(sdkRoot, "dist", "cjs", "runtimeArtifacts.js")
    const cliVersionEntry = path.join(sdkRoot, "dist", "cjs", "cliVersion.js")
    if (!fs.existsSync(runtimeArtifactsEntry) || !fs.existsSync(cliVersionEntry)) 
{
      throw new Error("The optional Copilot SDK runtime bundle is damaged. Use Repair.")
    }
    const requireFromInstall = createRequire(path.join(directory, "package.json"))
    const runtimeArtifacts = requireFromInstall(runtimeArtifactsEntry) as {
      ensureRuntimeBundle: (
        version: string,
        options: { platform: string; packageSearchPaths: string[] }
      ) => Promise<string>
    }
    const cliVersion = requireFromInstall(cliVersionEntry) as {
      COPILOT_CLI_VERSION: string
    }
    const runtimePath = await runtimeArtifacts.ensureRuntimeBundle(
      cliVersion.COPILOT_CLI_VERSION,
      {
        platform,
        packageSearchPaths: [path.join(directory, "node_modules")]
      }
    )
    if (!fs.existsSync(runtimePath)) 
{
      throw new Error(`The Copilot SDK ${platform} runtime could not be materialized.`)
    }
    return runtimePath
  }

  public status(): OptionalComponentStatus 
{
    const snapshot = readStatus(this.root)
    if (snapshot?.state === "installing" || snapshot?.state === "updating" ||
      snapshot?.state === "uninstalling") 
{
      return this.present(snapshot)
    }
    const verified = this.verifyInstalled()
    if (verified) 
{
      const state: OptionalComponentState =
        verified.version === COPILOT_SDK_VERSION ? "installed" : "error"
      return {
        component: "copilot-sdk",
        state,
        pinnedVersion: COPILOT_SDK_VERSION,
        installed: true,
        installedVersion: verified.version,
        repairable: state === "error",
        directory: installDirectory(this.root),
        message: state === "installed"
          ? `SDK ${verified.version} is installed.`
          : `Installed SDK ${verified.version} differs from pinned compatible version ${COPILOT_SDK_VERSION}.`
      }
    }
    if (snapshot?.state === "error") 
{
      return this.present(snapshot)
    }
    return {
      component: "copilot-sdk",
      state: "missing",
      pinnedVersion: COPILOT_SDK_VERSION,
      installed: false,
      repairable: fs.existsSync(this.root),
      directory: installDirectory(this.root),
      message: "Copilot SDK is not installed."
    }
  }

  private present(snapshot: OptionalComponentSnapshot): OptionalComponentStatus 
{
    const verified = this.verifyInstalled()
    return {
      component: "copilot-sdk",
      state: snapshot.state,
      pinnedVersion: COPILOT_SDK_VERSION,
      installed: !!verified,
      ...(verified ? { installedVersion: verified.version } : {}),
      progress: snapshot.progress,
      phase: snapshot.phase,
      message: snapshot.message,
      repairable: snapshot.state === "error",
      directory: installDirectory(this.root)
    }
  }

  public verifyInstalled(): { version: string } | undefined 
{
    try 
{
      const directory = installDirectory(this.root)
      const packageJson = path.join(directory, "node_modules", "@microsoft", "copilot-sdk", "package.json")
      const packageValue = JSON.parse(fs.readFileSync(packageJson, "utf8")) as { version?: string }
      if (!packageValue.version) return undefined
      const platform = platformPackageName()
      if (platform) 
{
        const platformJson = path.join(directory, "node_modules", ...platform.split("/"), "package.json")
        if (!fs.existsSync(platformJson)) return undefined
        const platformPrebuild =
          platform === "@microsoft/copilot-sdk-linux-x64" ? "linux-x64" :
          platform === "@microsoft/copilot-sdk-linux-arm64" ? "linux-arm64" :
          platform === "@microsoft/copilot-sdk-linuxmusl-x64" ? "linuxmusl-x64" :
          platform === "@microsoft/copilot-sdk-linuxmusl-arm64" ? "linuxmusl-arm64" :
          platform === "@microsoft/copilot-sdk-darwin-x64" ? "darwin-x64" :
          platform === "@microsoft/copilot-sdk-darwin-arm64" ? "darwin-arm64" :
          platform === "@microsoft/copilot-sdk-win32-x64" ? "win32-x64" :
          platform === "@microsoft/copilot-sdk-win32-arm64" ? "win32-arm64" : undefined
        const prebuild = platformPrebuild
          ? path.join(directory, "node_modules", ...platform.split("/"), "prebuilds", platformPrebuild)
          : undefined
        if (prebuild) 
{
          const runtimeNode = path.join(prebuild, "runtime.node")
          const wrapper = path.join(prebuild, platform.includes("win32") ? "copilot-runtime.exe" : "copilot-runtime")
          if (!fs.existsSync(runtimeNode) || !fs.existsSync(wrapper)) return undefined
        }
      }
      const main = path.join(directory, "node_modules", "@microsoft", "copilot-sdk", "dist", "cjs", "index.js")
      if (!fs.existsSync(main)) return undefined
      return { version: packageValue.version }
    }
 catch 
{
      return undefined
    }
  }

  public async install(update = false): Promise<OptionalComponentStatus> 
{
    const release = acquireLock(this.root)
    if (!release) 
{
      return this.present({
        component: "copilot-sdk",
        state: "installing",
        progress: 5,
        phase: "lock",
        message: "Another Moriarty instance is installing or updating the Copilot SDK."
      })
    }
    const executable = npmExecutable()
    if (!executable) 
{
      const snapshot: OptionalComponentSnapshot = {
        component: "copilot-sdk",
        state: "error",
        progress: 0,
        phase: "prerequisite",
        message: "npm is unavailable. Install Node.js/npm, then repair the Copilot SDK."
      }
      writeStatus(this.root, snapshot)
      release()
      return this.present(snapshot)
    }
    fs.mkdirSync(this.root, { recursive: true })
    const staging = fs.mkdtempSync(path.join(this.root, `.install-${process.pid}-`))
    const state: OptionalComponentState = update ? "updating" : "installing"
    const updating = (progress: number, phase: string, message: string) => 
{
      writeStatus(this.root, { component: "copilot-sdk", state, progress, phase, message })
      logger.info(`[Copilot SDK] ${message}`)
    }
    try 
{
      updating(update ? 10 : 5, "prepare", update ? "Updating Copilot SDK..." : "Installing Copilot SDK...")
      const args = [
        "install",
        "--prefix",
        staging,
        "--no-save",
        "--package-lock=false",
        "--omit=dev",
        "--no-audit",
        "--no-fund",
        "--save-exact",
        `@microsoft/copilot-sdk@${COPILOT_SDK_VERSION}`,
        ...(platformPackageName()
          ? [`${platformPackageName()}@${COPILOT_SDK_VERSION}`]
          : [])
      ]
      await runNpm(executable, args, (text) => 
{
        if (/added|audited|deprecated|warn/i.test(text)) 
{
          updating(55, "download", "Downloading and resolving Copilot SDK dependencies...")
        }
      })
      updating(85, "verify", "Verifying Copilot SDK native runtime...")
      const stagingPackage = path.join(staging, "node_modules", "@microsoft", "copilot-sdk", "package.json")
      if (!fs.existsSync(stagingPackage)) throw new Error("npm did not install @microsoft/copilot-sdk.")
      const staged = JSON.parse(fs.readFileSync(stagingPackage, "utf8")) as { version?: string }
      if (staged.version !== COPILOT_SDK_VERSION) 
{
        throw new Error(`Expected SDK ${COPILOT_SDK_VERSION}, but npm installed ${staged.version ?? "an unknown version"}.`)
      }
      const target = installDirectory(this.root)
      const backup = `${target}.backup-${process.pid}`
      if (fs.existsSync(target)) 
{
        fs.rmSync(backup, { recursive: true, force: true })
        fs.renameSync(target, backup)
      }
      try 
{
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.renameSync(staging, target)
      }
 catch (error) 
{
        if (fs.existsSync(backup)) fs.renameSync(backup, target)
        throw error
      }
      fs.rmSync(backup, { recursive: true, force: true })
      writeStatus(this.root, {
        component: "copilot-sdk",
        state: "installed",
        installedVersion: COPILOT_SDK_VERSION,
        progress: 100,
        phase: "complete",
        message: `Copilot SDK ${COPILOT_SDK_VERSION} is installed.`
      })
      return this.status()
    }
 catch (error) 
{
      fs.rmSync(staging, { recursive: true, force: true })
      const message = error instanceof Error ? error.message : String(error)
      logger.error(`[Copilot SDK] Installation failed: ${message}`)
      writeStatus(this.root, {
        component: "copilot-sdk",
        state: "error",
        progress: 0,
        phase: "failed",
        message: `Copilot SDK installation failed: ${message}`
      })
      return this.present(readStatus(this.root)!)
    }
 finally 
{
      release()
    }
  }

  public async uninstall(): Promise<OptionalComponentStatus> 
{
    const release = acquireLock(this.root)
    if (!release) 
{
      return this.present({
        component: "copilot-sdk",
        state: "uninstalling",
        progress: 5,
        phase: "lock",
        message: "Another Moriarty instance is changing the Copilot SDK."
      })
    }
    try 
{
      writeStatus(this.root, {
        component: "copilot-sdk",
        state: "uninstalling",
        progress: 50,
        phase: "remove",
        message: "Removing the optional Copilot SDK..."
      })
      fs.rmSync(installDirectory(this.root), { recursive: true, force: true })
      writeStatus(this.root, {
        component: "copilot-sdk",
        state: "missing",
        progress: 100,
        phase: "complete",
        message: "Copilot SDK removed. Authentication state was preserved."
      })
      return this.status()
    }
 finally 
{
      release()
    }
  }

  public loadSdk(): LoadedCopilotSdk 
{
    ensureSdkRuntimePlatformDetection()
    const verified = this.verifyInstalled()
    if (!verified) throw new Error("The optional Copilot SDK is not installed. Install it from the Copilot provider configuration.")
    const entry = path.join(installDirectory(this.root), "node_modules", "@microsoft", "copilot-sdk", "dist", "cjs", "index.js")
    if (!fs.existsSync(entry)) throw new Error("The optional Copilot SDK installation is damaged. Use Repair.")
    const requireFromInstall = createRequire(path.join(installDirectory(this.root), "package.json"))
    const sdk = requireFromInstall(entry) as Partial<LoadedCopilotSdk>
    if (!sdk.CopilotClient || !sdk.RuntimeConnection) 
{
      throw new Error("The optional Copilot SDK installation is incompatible. Use Repair.")
    }
    return sdk as LoadedCopilotSdk
  }
}
