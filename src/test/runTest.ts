import { runTests } from "@vscode/test-electron"
import { execFileSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"

async function main() 
{
  const startTime = new Date()
  const extensionDevelopmentPath = process.env.MORIARTY_TEST_EXTENSION_ROOT
    ? path.resolve(process.env.MORIARTY_TEST_EXTENSION_ROOT)
    : path.resolve(__dirname, "../../")
  const suiteIndexPath = process.env.MORIARTY_TEST_COMPILED_ROOT
    ? path.resolve(process.env.MORIARTY_TEST_COMPILED_ROOT, "test/suite/index")
    : path.resolve(__dirname, "./suite/index")
  const runId =
    process.env.MORIARTY_TEST_RUN_ID ||
    `moriarty-${startTime.toISOString().replace(/[:.]/g, "-")}-${process.pid}`
  const scratchRoot = path.resolve(
    process.env.MORIARTY_TEST_SCRATCH_ROOT ||
    path.join(os.tmpdir(), "moriarty-tests")
  )
  const runScratch = process.env.MORIARTY_TEST_LOCKED === "1"
    ? scratchRoot
    : path.join(scratchRoot, runId)
  const reportRoot = path.resolve(
    process.env.MORIARTY_TEST_REPORT_ROOT ||
    path.join(extensionDevelopmentPath, "test-results")
  )
  const runReport = process.env.MORIARTY_TEST_PARENT_RUN === "1"
    ? reportRoot
    : path.join(reportRoot, runId)
  const userDataDir = path.join(runScratch, "user-data")
  const extensionsDir = path.join(runScratch, "extensions")
  const workspaceDir = path.join(runScratch, "workspace")
  const projectHomeDir = path.join(runScratch, "project-home")
  const gitHomeDir = path.join(runScratch, "home")
  const gitConfigFile = path.join(runScratch, "gitconfig")
  const globalStorageDir = path.join(runScratch, "storage", "global")
  const workspaceStorageDir = path.join(runScratch, "storage", "workspace")
  const databaseDir = path.join(runScratch, "databases")
  const logDir = path.join(runScratch, "logs")
  const providersDir = path.join(runScratch, "providers")
  const activeDir = path.join(scratchRoot, "active")
  const lockPath = path.join(activeDir, `${runId}.lock`)

  const revision = (() => 
{
    try 
{
      return execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: extensionDevelopmentPath,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim()
    }
 catch 
{
      return "unknown"
    }
  })()

  const writeJson = (file: string, value: unknown) => 
{
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
  }
  const appendEvent = (event: Record<string, unknown>) => 
{
    fs.mkdirSync(runReport, { recursive: true })
    fs.appendFileSync(
      path.join(runReport, "events.jsonl"),
      `${JSON.stringify({ time: new Date().toISOString(), runId, ...event })}\n`
    )
  }

  const timingFile = path.join(runReport, "timing-launcher.jsonl")
  const launcherStartedAt = startTime.getTime()
  const appendTiming = (phase: string, detail: Record<string, unknown> = {}) => 
  {
    try 
    {
      fs.mkdirSync(runReport, { recursive: true })
      fs.appendFileSync(
        timingFile,
        `${JSON.stringify({ time: new Date().toISOString(), elapsedMs: Date.now() - launcherStartedAt, runId, phase, ...detail })}\n`
      )
    } 
    catch 
    {
      // Timing is diagnostic only; a failed write must not disturb the run.
    }
  }
  appendTiming("launcher_started", { mode: process.env.MORIARTY_TEST_MODE || "vscode" })
  process.on("exit", () => appendTiming("launcher_process_exit", { exitCode: process.exitCode ?? 0, shutdownMs: Date.now() - launcherStartedAt }))

  if (process.env.MORIARTY_TEST_LOCKED !== "1") 
{
    fs.mkdirSync(activeDir, { recursive: true })
    for (const file of fs.readdirSync(activeDir).filter((entry) => entry.endsWith(".lock"))) 
{
      try 
{
        const lock = JSON.parse(fs.readFileSync(path.join(activeDir, file), "utf8"))
        if (lock.pid && lock.pid !== process.pid) 
{
          try 
{
            process.kill(lock.pid, 0)
            console.error(`Another test run is active: ${lock.runId || file} (PID ${lock.pid})`)
            process.exitCode = 3
            return
          }
 catch 
{
            fs.rmSync(path.join(activeDir, file), { force: true })
          }
        }
      }
 catch 
{
        // Ignore malformed unrelated lock files.
      }
    }
  }

  for (const directory of [
    runScratch,
    runReport,
    userDataDir,
    extensionsDir,
    workspaceDir,
    projectHomeDir,
    gitHomeDir,
    globalStorageDir,
    workspaceStorageDir,
    databaseDir,
    logDir,
    providersDir,
    activeDir
  ]) 
{
    fs.mkdirSync(directory, { recursive: true })
  }

  const fileSelection = (process.env.MORIARTY_TEST_FILES || "")
    .split(",")
    .map((file) => file.trim())
    .filter(Boolean)

  const callerProviderFile = (process.env.MORIARTY_DEV_PROVIDERS_FILE || "").trim()
  const providerFile = callerProviderFile ||
    path.resolve(extensionDevelopmentPath, "src/test/moriarty-providers.json")
  try 
{
    if (!fs.existsSync(providerFile)) 
{
      throw new Error(
        `MORIARTY_DEV_PROVIDERS_FILE points to a missing provider fixture: ${providerFile}`
      )
    }
    let providers: unknown
    try 
{
      providers = JSON.parse(fs.readFileSync(providerFile, "utf8"))
    }
 catch (error) 
{
      throw new Error(
        `Could not parse MORIARTY_DEV_PROVIDERS_FILE at ${providerFile}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
    const providerEntries = Array.isArray(providers)
      ? providers
      : providers && typeof providers === "object"
        ? Object.values(providers as Record<string, unknown>)
        : []
    if (!providerEntries.length) 
{
      throw new Error(
        `The development provider fixture is empty: ${providerFile}`
      )
    }
    const validProviderEntry = providerEntries.find((entry) =>
      entry &&
      typeof entry === "object" &&
      typeof (entry as Record<string, unknown>).provider === "string" &&
      typeof (entry as Record<string, unknown>).type === "string"
    )
    if (!validProviderEntry) 
{
      throw new Error(
        `Invalid development provider fixture: ${providerFile} has no valid provider entries`
      )
    }
  }
 catch (error) 
{
    const message = error instanceof Error ? error.message : String(error)
    const failure = {
      schemaVersion: 1,
      runId,
      sourceRevision: revision,
      status: "failed",
      phase: "provider-bootstrap",
      startTime: startTime.toISOString(),
      completionTime: new Date().toISOString(),
      infrastructureErrors: [message],
      cleanup: { status: "pending", removed: [], retained: false, errors: [] }
    }
    writeJson(path.join(runReport, "run.json"), failure)
    appendEvent({ event: "provider_bootstrap_error", message })
    if (process.env.MORIARTY_TEST_LOCKED !== "1") 
{
      try 
{
        fs.rmSync(runScratch, { recursive: true, force: true })
        fs.rmSync(lockPath, { force: true })
      }
 catch 
{
        // Report cleanup failure in the manifest below.
      }
    }
    console.error(message)
    process.exitCode = 1
    return
  }

  const settings = {
    "moriarty.projectHome": projectHomeDir,
    "moriarty.chatToolsIntentCompilerEnabled": false,
    "moriarty.promptCompiler.enabled": false,
    "moriarty.agents.startupSelection": "off",
    "moriarty.agents": {
      autoDiscover: false,
      searchPaths: [],
      definitions: [],
      excludedPaths: [],
      ignoreAgentToolRestrictions: false
    },
    "moriarty.chatToolsMcpServers": {},
    "moriarty.mcpNeverAskAgain": false
  }
  fs.mkdirSync(path.join(workspaceDir, ".vscode"), { recursive: true })
  fs.writeFileSync(
    path.join(workspaceDir, ".vscode/settings.json"),
    `${JSON.stringify(settings, null, 2)}\n`
  )
  fs.mkdirSync(path.join(userDataDir, "User"), { recursive: true })
  fs.writeFileSync(
    path.join(userDataDir, "User/settings.json"),
    `${JSON.stringify(settings, null, 2)}\n`
  )
  fs.writeFileSync(
    gitConfigFile,
    "[user]\n\tname = Moriarty Test\n\temail = moriarty.test@example.invalid\n[safe]\n\tbareRepository = all\n"
  )
  const codeWorkspaceFile = path.join(workspaceDir, "moriarty-test.code-workspace")
  fs.writeFileSync(
    codeWorkspaceFile,
    `${JSON.stringify({
      folders: [{ name: "Moriarty test repository", path: extensionDevelopmentPath }],
      settings
    }, null, 2)}\n`
  )

  if (process.env.MORIARTY_TEST_LOCKED !== "1") 
{
    writeJson(lockPath, {
      runId,
      pid: process.pid,
      startedAt: startTime.toISOString(),
      scratch: runScratch,
      report: runReport
    })
  }

  const manifestPath = path.join(runReport, "run.json")
  const existingManifest =
    process.env.MORIARTY_TEST_PARENT_RUN === "1"
      ? (() => 
{
          try 
{
            return JSON.parse(fs.readFileSync(manifestPath, "utf8"))
          }
 catch 
{
            return undefined
          }
        })()
      : undefined
  const manifest = existingManifest || {
    schemaVersion: 1,
    runId,
    sourceRevision: revision,
    testConfiguration: {
      mode: process.env.MORIARTY_TEST_MODE || "vscode",
      scratchRoot: runScratch,
      reportRoot: runReport,
      live: process.env.MORIARTY_LIVE === "1"
    },
    requestedSelection: {
      mode: process.env.MORIARTY_TEST_MODE || "vscode",
      files: fileSelection,
      grep: process.env.MORIARTY_TEST_GREP || ""
    },
    inventory: {
      standaloneFiles: 0,
      integrationFiles: 85
    },
    status: "starting",
    phase: "extension-host",
    pid: process.pid,
    startTime: startTime.toISOString(),
    completionTime: undefined,
    durationMs: 0,
    discovered: 0,
    selected: 0,
    executed: 0,
    pass: 0,
    fail: 0,
    pending: 0,
    skip: 0,
    tests: [],
    processResults: [],
    infrastructureErrors: [],
    cleanup: { status: "pending", removed: [], retained: false, errors: [] }
  }
  manifest.status = "running"
  manifest.phase = "extension-host"
  manifest.pid = process.pid
  writeJson(manifestPath, manifest)
  fs.mkdirSync(runScratch, { recursive: true })
  writeJson(path.join(runScratch, "manifest.json"), manifest)

  appendEvent({ event: "run_started", phase: "extension-host" })

  const refreshTestResultsFromDisk = () => 
{
    try 
{
      const onDisk = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
      for (const key of [
        "discovered",
        "selected",
        "executed",
        "pass",
        "fail",
        "pending",
        "skip",
        "tests"
      ]) 
{
        if (onDisk[key] !== undefined) 
{
          (manifest as Record<string, unknown>)[key] = onDisk[key]
        }
      }
    }
 catch 
{
      // The host process can complete before a JSON reporter writes.
    }
  }

  const grep = process.env.MORIARTY_TEST_GREP?.trim() || ""
  const override = process.env.MORIARTY_DEV_PROVIDERS_OVERRIDE?.trim() ||
    (process.env.MORIARTY_LIVE === "1" ? "1" : "1")
  // The variable decides how the editor process starts, and it is inherited from whatever ran this
  // script; the launcher merges its own environment into the child's, so setting only the child copy
  // does not change the start. Suites that need node-through-Electron set it for their own children,
  // so dropping it here affects only this launch.
  delete process.env.ELECTRON_RUN_AS_NODE
  const env: Record<string, string | undefined> = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: undefined,
    ELECTRON_NO_ATTACH_CONSOLE: undefined,
    VSCODE_CLI: undefined,
    VSCODE_IPC_HOOK: undefined,
    VSCODE_PID: undefined,
    VSCODE_CWD: undefined,
    MORIARTY_TEST_RUN_ID: runId,
    MORIARTY_TEST_SCRATCH_ROOT: runScratch,
    MORIARTY_TEST_REPORT_ROOT: runReport,
    MORIARTY_TEST_RESULTS_FILE: path.join(runReport, "integration-results.jsonl"),
    MORIARTY_TEST_USER_DATA_DIR: userDataDir,
    MORIARTY_TEST_EXTENSION_DIR: extensionsDir,
    MORIARTY_TEST_WORKSPACE_DIR: workspaceDir,
    MORIARTY_TEST_GLOBAL_STORAGE_DIR: globalStorageDir,
    MORIARTY_TEST_WORKSPACE_STORAGE_DIR: workspaceStorageDir,
    MORIARTY_TEST_DATABASE_DIR: databaseDir,
    MORIARTY_TEST_LOG_DIR: logDir,
    MORIARTY_TEST_PROVIDER_DIR: providersDir,
    HOME: gitHomeDir,
    USERPROFILE: gitHomeDir,
    PATH: process.env.PATH || "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfigFile,
    MORIARTY_GIT_EMAIL: "moriarty.test@example.invalid",
    MORIARTY_DEV_PROVIDERS_FILE: providerFile,
    MORIARTY_DEV_PROVIDERS_OVERRIDE: override,
    MORIARTY_TEST_GREP: grep
  }

  const launchStartedAt = Date.now()
  appendTiming("electron_launch_started", { extensionTestsPath: suiteIndexPath })
  try 
{
    const code = await runTests({
      extensionDevelopmentPath,
      extensionTestsPath: suiteIndexPath,
      extensionTestsEnv: env,
      reuseMachineInstall: false,
      launchArgs: [
        codeWorkspaceFile,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extensionsDir}`,
        "--disable-extensions",
        "--disable-gpu",
        "--ozone-platform=x11",
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        "--disable-updates"
      ]
    })

    appendTiming("electron_run_finished", { exitCode: code, runMs: Date.now() - launchStartedAt })
    refreshTestResultsFromDisk()
    manifest.status = code === 0 ? "passed" : "failed"
    manifest.phase = "complete"
    manifest.completionTime = new Date().toISOString()
    manifest.durationMs = Date.now() - startTime.getTime()
    manifest.processResults.push({
      label: "vscode-integration",
      pid: process.pid,
      startTime: startTime.toISOString(),
      completionTime: manifest.completionTime,
      exitCode: code,
      signal: undefined
    })
    writeJson(manifestPath, manifest)
    appendEvent({
      event: "process_exit",
      label: "vscode-integration",
      exitCode: code
    })

    if (code !== 0) 
{
      console.error(`VS Code integration tests failed with exit code ${code}`)
      process.exitCode = code
    }
  }
 catch (error) 
{
    refreshTestResultsFromDisk()
    const message = error instanceof Error ? error.message : String(error)
    manifest.status = "failed"
    manifest.phase = "failed"
    manifest.infrastructureErrors.push(message)
    manifest.completionTime = new Date().toISOString()
    manifest.durationMs = Date.now() - startTime.getTime()
    writeJson(manifestPath, manifest)
    appendEvent({ event: "extension_host_error", message })
    console.error(message)
    console.error("Failed to launch or complete the VS Code integration tests")
    process.exitCode = 1
  }
 finally 
{
    refreshTestResultsFromDisk()
    appendTiming("cleanup_started")
    if (process.env.MORIARTY_TEST_LOCKED !== "1") 
{
      if (process.env.MORIARTY_TEST_RETAIN_FAILED !== "1" || manifest.status === "passed") 
{
        try 
{
          fs.rmSync(runScratch, { recursive: true, force: true })
          manifest.cleanup = {
            status: "complete",
            removed: [runScratch],
            retained: false,
            errors: []
          }
        }
 catch (cleanupError) 
{
          const cleanupMessage =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
          manifest.cleanup = {
            status: "failed",
            removed: [],
            retained: true,
            errors: [cleanupMessage]
          }
          manifest.infrastructureErrors.push(`Cleanup failed: ${cleanupMessage}`)
          console.error(`Test cleanup failed: ${cleanupMessage}`)
        }
      }
 else 
{
        manifest.cleanup = {
          status: "complete",
          removed: [],
          retained: true,
          errors: []
        }
      }
      try 
{
        fs.rmSync(lockPath, { force: true })
      }
 catch (cleanupError) 
{
        manifest.infrastructureErrors.push(
          `Lock cleanup failed: ${
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
          }`
        )
      }
      writeJson(manifestPath, manifest)
      appendEvent({ event: "run_completed", status: manifest.status, cleanup: manifest.cleanup.status })
    }
 else 
{
      writeJson(manifestPath, manifest)
      appendEvent({ event: "run_completed", status: manifest.status, cleanup: "delegated" })
    }
    appendTiming("cleanup_finished", { status: manifest.cleanup.status, cleanupMs: Date.now() - launchStartedAt })
  }
}

main()
