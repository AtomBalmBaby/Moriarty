import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"

import { findOrphanTestArtifacts, findStaleCompiledArtifacts } from "./test-artifacts.mjs"
import { MoriartyDebugLock } from "./moriarty-debug-lock.mjs"

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repositoryRoot = path.resolve(scriptDir, "..")
const args = process.argv.slice(2)

const optionValue = (name) => {
  const equals = args.find((arg) => arg.startsWith(`--${name}=`))
  if (equals) return equals.slice(name.length + 3)
  const direct = args.find((arg) => arg === `--${name}`)
  if (direct) return args[args.indexOf(direct) + 1]
  return undefined
}

const hasOption = (name) => args.includes(`--${name}`) || args.some((arg) => arg.startsWith(`--${name}=`))
const repeatedOption = (name) => args.flatMap((arg, index) =>
  arg === `--${name}` ? [args[index + 1]] : arg.startsWith(`--${name}=`) ? [arg.slice(name.length + 3)] : []
).filter(Boolean)

const mode = optionValue("mode") || (hasOption("live") ? "live" : "all")
const providerFileOption = optionValue("provider-file")
const workers = Number(optionValue("workers") || process.env.MORIARTY_TEST_WORKERS || "8")
const timeoutMs = Number(optionValue("timeout") || process.env.MORIARTY_TEST_TIMEOUT_MS || "0")
const scratchRoot = path.resolve(optionValue("scratch-root") || process.env.MORIARTY_TEST_SCRATCH_ROOT || path.join(os.tmpdir(), "moriarty-tests"))
const reportRoot = path.resolve(optionValue("report-root") || process.env.MORIARTY_TEST_REPORT_ROOT || path.join(repositoryRoot, "test-results"))
const retainFailed = hasOption("retain-failed")
const statusRunId = optionValue("status")
const cancelRunId = optionValue("cancel")
const jsonOnly = hasOption("json")
const now = () => new Date().toISOString()
const randomSuffix = () => Math.random().toString(16).slice(2, 10)
const worktreeKey = crypto.createHash("sha256").update(path.resolve(repositoryRoot)).digest("hex").slice(0, 12)

const runId = optionValue("run-id") || process.env.MORIARTY_TEST_RUN_ID || `moriarty-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomSuffix()}`
const runScratch = path.join(scratchRoot, worktreeKey, runId)
const runReport = path.join(reportRoot, worktreeKey, runId)
const scratchManifestPath = path.join(runScratch, "manifest.json")
const manifestPath = path.join(runReport, "run.json")
const eventsPath = path.join(runReport, "events.jsonl")
const activeDir = path.join(scratchRoot, "active")
const lockPath = path.join(activeDir, `${runId}.lock`)

const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
const appendEvent = (event) => {
  fs.mkdirSync(runReport, { recursive: true })
  fs.appendFileSync(eventsPath, `${JSON.stringify(event)}\n`)
}

const harnessTimingPath = path.join(runReport, "timing-harness.jsonl")
const harnessStartedAt = Date.now()
const appendHarnessTiming = (phase, detail = {}) => 
{
  try 
  {
    fs.mkdirSync(runReport, { recursive: true })
    fs.appendFileSync(harnessTimingPath, `${JSON.stringify({ time: now(), elapsedMs: Date.now() - harnessStartedAt, runId, phase, ...detail })}\n`)
  } 
  catch 
  {
    // Timing is diagnostic only; a failed write must not disturb the run.
  }
}
appendHarnessTiming("harness_started", { mode, workers })
process.on("exit", () => appendHarnessTiming("harness_process_exit", { elapsedMs: Date.now() - harnessStartedAt }))

const getRevision = () => {
  try {
    return fs.existsSync(path.join(repositoryRoot, ".git"))
      ? (spawnSync("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, encoding: "utf8" }).stdout?.trim() || "unknown")
      : "unknown"
  } catch {
    return "unknown"
  }
}

const processAlive = (pid) => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

const partitionedReportRoot = path.join(reportRoot, worktreeKey)
const findReport = (id) => id
  ? path.join(partitionedReportRoot, id, "run.json")
  : path.join(partitionedReportRoot, "latest.json")

if (statusRunId || hasOption("status")) {
  const id = statusRunId
  const file = id ? findReport(id) : findReport(undefined)
  if (!fs.existsSync(file)) {
    console.error(`No test run found${id ? ` for ${id}` : ""}.`)
    process.exit(2)
  }
  const report = readJson(file)
  const lockOwner = (() => {
    if (!fs.existsSync(activeDir)) return null
    for (const name of fs.readdirSync(activeDir)) {
      if (!name.endsWith(".lock")) continue
      const lock = readJson(path.join(activeDir, name))
      if (lock && lock.runId === report?.runId && processAlive(lock.pid)) return lock
    }
    return null
  })()
  const failedTests = (report?.tests || []).filter((test) => test.state === "fail")
  const runManifestPath = report?.testConfiguration?.runReport
    ? path.join(path.resolve(report.testConfiguration.runReport), "run.json")
    : report?.runId
      ? path.join(partitionedReportRoot, report.runId, "run.json")
      : path.resolve(file)
  const reportDirectory = path.dirname(runManifestPath)
  const enriched = {
    ...report,
    worktreeKey,
    reportDirectory,
    manifestPath: runManifestPath,
    lockOwner: lockOwner ? { runId: lockOwner.runId, pid: lockOwner.pid, active: true } : null,
    statusDetail: lockOwner ? "running" : report?.status || "unknown",
    failedTests: failedTests.map((test) => ({
      title: test.title,
      suite: test.suite,
      source: test.source || test.file,
      assertionMessage: test.assertionMessage || test.message || test.failureMessage,
      expected: test.expected,
      actual: test.actual,
      stack: test.stack,
      location: test.location,
      infrastructureFailure: test.infrastructureFailure
    }))
  }
  console.log(JSON.stringify(enriched, null, 2))
  process.exit(0)
}

if (cancelRunId || hasOption("cancel")) {
  const id = cancelRunId
  const file = id ? findReport(id) : findReport(undefined)
  const manifest = readJson(file)
  if (!manifest) {
    console.error(`No test run found${id ? ` for ${id}` : ""}.`)
    process.exit(2)
  }
  if (!processAlive(manifest.pid)) {
    console.log(`Run ${manifest.runId} is not active (status=${manifest.status}).`)
    process.exit(0)
  }
  try {
    process.kill(manifest.pid, "SIGTERM")
    console.log(`Cancellation signal sent to run ${manifest.runId}.`)
  } catch (error) {
    console.error(`Could not cancel run ${manifest.runId}: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  process.exit(0)
}

const sourceRevision = getRevision()
const compiledRoot = path.join(runScratch, "test-build")
let standaloneFiles = fs.existsSync(path.join(compiledRoot, "test/standalone"))
  ? fs.readdirSync(path.join(compiledRoot, "test/standalone")).filter((file) => file.endsWith(".standalone.js")).map((file) => path.join(compiledRoot, "test/standalone", file))
  : []
let suiteFiles = fs.existsSync(path.join(compiledRoot, "test/suite"))
  ? fs.readdirSync(path.join(compiledRoot, "test/suite")).filter((file) => file.endsWith(".test.js")).map((file) => path.join(compiledRoot, "test/suite", file))
  : []

if (hasOption("list")) {
  console.log(JSON.stringify({
    standalone: { files: standaloneFiles.length, paths: standaloneFiles.map((file) => path.relative(repositoryRoot, file)) },
    integration: { files: suiteFiles.length, paths: suiteFiles.map((file) => path.relative(repositoryRoot, file)) }
  }, null, 2))
  process.exit(0)
}

if (!Number.isInteger(workers) || workers < 1) {
  console.error(`Invalid worker count: ${optionValue("workers") || workers}`)
  process.exit(2)
}

if (!["all", "standalone", "vscode", "live"].includes(mode)) {
  console.error(`Invalid mode: ${mode}`)
  process.exit(2)
}
if (hasOption("parallel")) {
  console.error("--parallel is not supported: Moriarty test and debug harness operations use one host-wide lock.")
  process.exit(2)
}
const resolvedScratch = path.resolve(scratchRoot)
const resolvedReport = path.resolve(reportRoot)
if (resolvedReport === resolvedScratch || resolvedReport.startsWith(resolvedScratch + path.sep) || resolvedScratch.startsWith(resolvedReport + path.sep)) {
  console.error(`Scratch root ${resolvedScratch} and report root ${resolvedReport} overlap; scratch cleanup could remove retained reports. Configure distinct, non-overlapping scratch and report roots.`)
  process.exit(2)
}

let debugLock
if (process.env.MORIARTY_TEST_LOCKED !== "1") {
  debugLock = new MoriartyDebugLock({
    repositoryRoot,
    operation: `${mode} test harness${repeatedOption("file").length ? `: ${repeatedOption("file").join(", ")}` : ""}${optionValue("grep") ? ` (${optionValue("grep")})` : ""}`
  })
  const lockResult = debugLock.acquire()
  if (!lockResult.ok) {
    if (lockResult.locked) console.error(lockResult.message)
    else console.error(lockResult.error)
    process.exit(3)
  }
}
fs.mkdirSync(activeDir, { recursive: true })

const partitionDir = path.join(resolvedScratch, worktreeKey)
const partitionStat = fs.lstatSync(partitionDir, { throwIfNoEntry: false })
if (partitionStat?.isSymbolicLink()) {
  if (debugLock) debugLock.release()
  console.error(`Scratch partition ${partitionDir} is a symlink; refusing cleanup that could redirect removal outside the intended directory.`)
  process.exit(4)
}
if (partitionStat && !partitionStat.isDirectory()) {
  if (debugLock) debugLock.release()
  console.error(`Scratch partition ${partitionDir} is not a directory.`)
  process.exit(4)
}

const cleanupErrors = []
const removedScratchRuns = []
if (partitionStat?.isDirectory()) {
  for (const name of fs.readdirSync(partitionDir)) {
    const previousScratch = path.join(partitionDir, name)
    try {
      const previousStat = fs.lstatSync(previousScratch, { throwIfNoEntry: false })
      if (!previousStat?.isDirectory() || previousStat.isSymbolicLink()) continue
      const previousManifest = readJson(path.join(previousScratch, "manifest.json"))
      if (previousManifest?.runId === runId) continue
      if (previousManifest?.pid && processAlive(previousManifest.pid)) continue
      if (previousManifest?.processResults?.some((result) => processAlive(result.pid))) continue
      fs.rmSync(previousScratch, { recursive: true, force: true })
      removedScratchRuns.push(previousScratch)
    } catch (error) {
      cleanupErrors.push(`Could not remove previous scratch ${previousScratch}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
if (cleanupErrors.length) {
  if (debugLock) debugLock.release()
  console.error(`Scratch cleanup could not complete safely for worktree ${worktreeKey}: ${cleanupErrors.join("; ")}`)
  process.exit(4)
}

fs.mkdirSync(runScratch, { recursive: true })
fs.mkdirSync(runReport, { recursive: true })
fs.mkdirSync(path.join(runScratch, "user-data"), { recursive: true })
fs.mkdirSync(path.join(runScratch, "extensions"), { recursive: true })
fs.mkdirSync(path.join(runScratch, "workspace"), { recursive: true })
fs.mkdirSync(path.join(runScratch, "storage"), { recursive: true })
fs.mkdirSync(path.join(runScratch, "databases"), { recursive: true })
fs.mkdirSync(path.join(runScratch, "logs"), { recursive: true })
fs.mkdirSync(path.join(runScratch, "repos"), { recursive: true })
fs.mkdirSync(path.join(runScratch, "providers"), { recursive: true })


const manifest = {
  schemaVersion: 1,
  runId,
  sourceRevision,
  testConfiguration: {
    mode,
    workers,
    scratchRoot: resolvedScratch,
    reportRoot: resolvedReport,
    runScratch,
    runReport,
    live: mode === "live" || process.env.MORIARTY_LIVE === "1",
    worktreeKey
  },
  requestedSelection: {
    mode,
    files: repeatedOption("file"),
    suite: optionValue("suite"),
    title: optionValue("title"),
    grep: optionValue("grep") || process.env.MORIARTY_TEST_GREP,
    live: mode === "live"
  },
  inventory: {
    standaloneFiles: standaloneFiles.length,
    integrationFiles: suiteFiles.length
  },
  status: "starting",
  exitCode: null,
  phase: "initializing",
  pid: process.pid,
  startTime: now(),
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
writeJson(manifestPath, manifest)
writeJson(scratchManifestPath, manifest)
writeJson(path.join(partitionedReportRoot, "latest.json"), manifest)
appendEvent({ time: now(), runId, event: "run_started", phase: manifest.phase })

const updateManifest = (patch) => 
{
  // The test host writes its own keys into this manifest, for example the timing breakdown and
  // hook failures. Adopting what is already on disk keeps those instead of overwriting them away.
  const onDisk = readJson(manifestPath)
  if (onDisk && typeof onDisk === "object") Object.assign(manifest, onDisk)
  Object.assign(manifest, patch)
  writeJson(manifestPath, manifest)
  writeJson(scratchManifestPath, manifest)
  writeJson(path.join(partitionedReportRoot, "latest.json"), manifest)
}

const childLog = path.join(runReport, "harness.log")
const appendLog = (text) => fs.appendFileSync(childLog, text)
appendLog(`run=${runId}\nphase=initializing\nmode=${mode}\n`)

const terminateProcessGroup = (child) => {
  if (!child.pid) return
  try {
    if (process.platform === "win32") child.kill("SIGTERM")
    else process.kill(-child.pid, "SIGTERM")
  } catch {
    child.kill?.("SIGTERM")
  }
}

const runProcess = (label, command, commandArgs, env = {}) => new Promise((resolve) => {
  updateManifest({ phase: label, status: "running" })
  appendEvent({ time: now(), runId, event: "phase_started", phase: label, command })
  appendLog(`phase=${label}\ncommand=${command} ${commandArgs.join(" ")}\n`)
  const phaseStartedAt = Date.now()
  let firstOutputAt = 0
  appendHarnessTiming("phase_started", { phase: label, command })
  const child = spawn(command, commandArgs, {
    cwd: repositoryRoot,
    env: { ...process.env, ...env, MORIARTY_TEST_RUN_ID: runId, MORIARTY_TEST_SCRATCH_ROOT: runScratch, MORIARTY_TEST_REPORT_ROOT: runReport, MORIARTY_TEST_LOCKED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32"
  })
  activeChild = child
  manifest.pid = process.pid
  writeJson(lockPath, { runId, pid: process.pid, startedAt: now(), scratch: runScratch, report: runReport })
  updateManifest({ pid: process.pid })

  let timeout
  const progress = setInterval(() => {
    const elapsedSeconds = Math.round((Date.now() - new Date(manifest.startTime).getTime()) / 1000)
    if (!jsonOnly) console.log(`[${runId}] phase=${label} elapsed=${elapsedSeconds}s status=running`)
  }, 10000)

  if (timeoutMs > 0) {
    timeout = setTimeout(() => {
      appendEvent({ time: now(), runId, event: "test_timeout", phase: label, timeoutMs })
      manifest.infrastructureErrors.push(`Test timeout after ${timeoutMs} ms in phase ${label}`)
      terminateProcessGroup(child)
    }, timeoutMs)
  }

  child.stdout?.on("data", (chunk) => 
  {
    const text = chunk.toString("utf8")
    if (!firstOutputAt) 
    {
      firstOutputAt = Date.now()
      appendEvent({ time: now(), runId, event: "phase_first_output", phase: label, stream: "stdout", latencyMs: firstOutputAt - phaseStartedAt })
      appendHarnessTiming("phase_first_output", { phase: label, stream: "stdout", latencyMs: firstOutputAt - phaseStartedAt })
    }
    appendLog(text)
    if (!jsonOnly) process.stdout.write(text)
  })
  child.stderr?.on("data", (chunk) => 
  {
    const text = chunk.toString("utf8")
    if (!firstOutputAt) 
    {
      firstOutputAt = Date.now()
      appendEvent({ time: now(), runId, event: "phase_first_output", phase: label, stream: "stderr", latencyMs: firstOutputAt - phaseStartedAt })
      appendHarnessTiming("phase_first_output", { phase: label, stream: "stderr", latencyMs: firstOutputAt - phaseStartedAt })
    }
    appendLog(text)
    if (!jsonOnly) process.stderr.write(text)
  })
  child.on("error", (error) => {
    appendEvent({ time: now(), runId, event: "process_launch_error", phase: label, message: error.message })
    manifest.infrastructureErrors.push(`Process launch failed in ${label}: ${error.message}`)
  })
  let settled = false
  const settle = (code, signal) => {
    if (settled) return
    settled = true
    clearInterval(progress)
    if (timeout) clearTimeout(timeout)
    const completedAt = Date.now()
    const durationMs = completedAt - phaseStartedAt
    const result = {
      label,
      pid: child.pid,
      startTime: new Date(phaseStartedAt).toISOString(),
      completionTime: now(),
      durationMs,
      firstOutputMs: firstOutputAt ? firstOutputAt - phaseStartedAt : null,
      exitCode: code,
      signal
    }
    manifest.processResults.push(result)
    appendEvent({ time: now(), runId, event: "process_exit", ...result })
    appendHarnessTiming("phase_finished", { phase: label, durationMs, firstOutputMs: result.firstOutputMs, exitCode: code, signal })
    resolve(result)
  }
  child.on("exit", settle)
  child.on("close", settle)
})


const buildIfNeeded = async () => {
  const buildStartedAt = Date.now()
  fs.mkdirSync(compiledRoot, { recursive: true })
  const compiledNodeModules = path.join(compiledRoot, "node_modules")
  if (!fs.existsSync(compiledNodeModules)) fs.symlinkSync(path.join(repositoryRoot, "node_modules"), compiledNodeModules, "dir")
  const stale = findStaleCompiledArtifacts(repositoryRoot, compiledRoot)
  const orphans = findOrphanTestArtifacts(repositoryRoot, compiledRoot)
  if (stale.length || orphans.length) {
    if (orphans.length) {
      for (const relative of orphans) {
        const artifact = path.join(compiledRoot, relative)
        fs.rmSync(artifact, { force: true })
        fs.rmSync(`${artifact}.map`, { force: true })
      }
    }
    const tsc = path.join(repositoryRoot, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc")
    const result = await runProcess("compile-tests", tsc, ["-p", ".", "--outDir", compiledRoot], {})
    if (result.exitCode !== 0) throw new Error(`Test compilation failed with exit code ${result.exitCode}`)
  }
  const standaloneDir = path.join(compiledRoot, "test/standalone")
  const suiteDir = path.join(compiledRoot, "test/suite")
  standaloneFiles = fs.existsSync(standaloneDir)
    ? fs.readdirSync(standaloneDir).filter((file) => file.endsWith(".standalone.js")).map((file) => path.join(standaloneDir, file))
    : []
  suiteFiles = fs.existsSync(suiteDir)
    ? fs.readdirSync(suiteDir).filter((file) => file.endsWith(".test.js")).map((file) => path.join(suiteDir, file))
    : []
  const remainingStale = findStaleCompiledArtifacts(repositoryRoot, compiledRoot)
  const remainingOrphans = findOrphanTestArtifacts(repositoryRoot, compiledRoot)
  if (remainingStale.length || remainingOrphans.length) {
    const staleSummary = remainingStale.slice(0, 10).map((entry) => `${entry.source} -> ${entry.artifact}`).join(", ")
    const orphanSummary = remainingOrphans.slice(0, 10).join(", ")
    throw new Error(
      "Test artifacts remain stale after automatic rebuild." +
      (staleSummary ? ` Stale: ${staleSummary}.` : "") +
      (orphanSummary ? ` Orphaned: ${orphanSummary}.` : "") +
      " Run npm run build-tests and inspect TypeScript compilation errors."
    )
  }
  appendHarnessTiming("build_check_finished", { durationMs: Date.now() - buildStartedAt, stale: remainingStale.length, orphans: remainingOrphans.length })
}

const runStandalone = async () => {
  await buildIfNeeded()
  let files = standaloneFiles
  const selectedFiles = repeatedOption("file")
  if (selectedFiles.length) {
    files = selectedFiles.map((file) => path.resolve(repositoryRoot, file))
      .map((file) => file.endsWith(".standalone.js") ? file : path.join(compiledRoot, "test/standalone", `${path.basename(file, path.extname(file)).replace(/\.standalone$/, "")}.standalone.js`))
      .filter((file) => fs.existsSync(file))
    if (!files.length) throw new Error("Invalid test file selection: no matching standalone test file.")
  }
  const tapReport = path.join(runReport, "standalone.tap")
  const commandArgs = [
    "--test",
    `--test-concurrency=${workers}`,
    ...(optionValue("grep") ? [`--test-name-pattern=${optionValue("grep")}`] : []),
    "--test-reporter=tap",
    `--test-reporter-destination=${tapReport}`,
    ...files
  ]
  const result = await runProcess("standalone", process.execPath, commandArgs, {
    MORIARTY_TEST_RUN_ID: runId,
    MORIARTY_TEST_RESULTS_FILE: path.join(runReport, "standalone-results.jsonl"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(runScratch, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "0",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.com"
  })
  if (fs.existsSync(tapReport)) {
    const text = fs.readFileSync(tapReport, "utf8")
    const summaryCount = (label) => {
      const match = text.match(new RegExp(`^# ${label}\\s+(\\d+)\\s*$`, "m"))
      return match ? Number(match[1]) : 0
    }
    const subtestNames = Array.from(text.matchAll(/^# Subtest:\s*(.+)$/gm))
      .map((match) => match[1].trim())
      .filter((title) => !/\.standalone\.js$/.test(title))
    const resultLines = Array.from(text.matchAll(/^(?:\s*)(ok|not ok)\s+\d+\s+-\s+(.+)$/gm))
      .map((match) => ({ state: match[1] === "ok" ? "pass" : "fail", title: match[2].trim() }))
      .filter((result) => !/\.standalone\.js$/.test(result.title))
    const pass = optionValue("grep")
      ? resultLines.filter((result) => result.state === "pass").length
      : summaryCount("pass")
    const fail = optionValue("grep")
      ? resultLines.filter((result) => result.state === "fail").length
      : summaryCount("fail")
    const pending = summaryCount("todo")
    const skip = summaryCount("skipped")
    const selected = optionValue("grep")
      ? subtestNames.length
      : (summaryCount("tests") || subtestNames.length)
    const executed = pass + fail + pending + skip
    const tests = subtestNames.map((title) => {
      const result = resultLines.find((entry) => entry.title === title)
      if (result?.state !== "fail") return { title, state: result?.state || "pending" }
      const titleIndex = text.indexOf(title)
      const resultIndex = text.indexOf("not ok", titleIndex)
      const nextResult = text.indexOf("# Subtest:", resultIndex + 1)
      const block = text.slice(resultIndex, nextResult === -1 ? text.length : nextResult)
      const messageMatch = block.match(/(?:error:|message:)\s*([^\n]+)/)
      const stackMatch = block.match(/stack:\s*\|?\s*\n((?:\s+.*\n?)+)/)
      const locationMatch = block.match(/(?:location:|at )\s*([^\n]+)/)
      const expectedMatch = block.match(/expected:\s*([^\n]+)/)
      const actualMatch = block.match(/actual:\s*([^\n]+)/)
      return {
        title,
        state: "fail",
        suite: "standalone",
        assertionMessage: messageMatch?.[1]?.trim(),
        expected: expectedMatch?.[1]?.trim(),
        actual: actualMatch?.[1]?.trim(),
        stack: stackMatch?.[1]?.replace(/^\s{4}/gm, "").trim(),
        location: locationMatch?.[1]?.trim()
      }
    })
    updateManifest({
      discovered: selected,
      selected,
      executed,
      pass,
      fail,
      pending,
      skip,
      tests
    })
    if (!jsonOnly) {
      console.log(`\n[${runId}] standalone: ${pass} passing, ${fail} failing, ${pending} pending, ${skip} skipped`)
    }
    if ((selected || executed) === 0) {
      throw new Error(optionValue("grep")
        ? `No tests selected by filter: ${optionValue("grep")}`
        : "No standalone tests were discovered")
    }
  }
  return result
}

const runVscode = async () => {
  await buildIfNeeded()
  const grep = optionValue("grep") || optionValue("suite") || optionValue("title")
  const files = repeatedOption("file")
  const live = mode === "live" || process.env.MORIARTY_LIVE === "1"
  const designatedProviderFile = path.join(repositoryRoot, ".vscode-test/moriarty-providers.json")
  const legacyProviderFile = path.join(os.homedir(), ".moriarty/moriarty-providers.json")
  const liveProviderFile = providerFileOption ||
    process.env.MORIARTY_DEV_PROVIDERS_FILE ||
    (fs.existsSync(designatedProviderFile) ? designatedProviderFile : legacyProviderFile)
  const deterministicProviderFile = providerFileOption ||
    path.join(repositoryRoot, "src/test/moriarty-providers.json")
  const result = await runProcess("vscode-integration", process.execPath, [path.join(compiledRoot, "test/runTest.js")], {
    MORIARTY_TEST_RUN_ID: runId,
    MORIARTY_TEST_PARENT_RUN: "1",
    MORIARTY_TEST_MODE: mode,
    MORIARTY_TEST_GREP: grep || process.env.MORIARTY_TEST_GREP || "",
    MORIARTY_TEST_FILES: files.join(","),
    MORIARTY_LIVE: live ? "1" : "0",
    MORIARTY_TEST_DETERMINISTIC: live ? "0" : "1",
    MORIARTY_DEV_PROVIDERS_FILE: live ? liveProviderFile : deterministicProviderFile,
    MORIARTY_TEST_EXTENSION_ROOT: repositoryRoot,
    MORIARTY_TEST_COMPILED_ROOT: compiledRoot,
    NODE_PATH: path.join(repositoryRoot, "node_modules"),
    MORIARTY_DEV_PROVIDERS_OVERRIDE: live
      ? (process.env.MORIARTY_DEV_PROVIDERS_OVERRIDE || "1")
      : "1"
  })
  const hostManifest = readJson(manifestPath)
  if (hostManifest?.infrastructureErrors?.length) {
    updateManifest({
      infrastructureErrors: Array.from(new Set([
        ...manifest.infrastructureErrors,
        ...hostManifest.infrastructureErrors
      ]))
    })
  }
  const integrationResultFile = path.join(runReport, "integration-results.jsonl")
  if (fs.existsSync(integrationResultFile)) {
    const tests = []
    for (const line of fs.readFileSync(integrationResultFile, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const event = JSON.parse(line)
        if (event.event === "test_result") {
          tests.push(event)
        }
      } catch {
        manifest.infrastructureErrors.push("Could not parse an integration test result line")
      }
    }
    const pass = tests.filter((test) => test.state === "pass").length
    const fail = tests.filter((test) => test.state === "fail").length
    const pending = tests.filter((test) => test.state === "pending").length
    const skip = tests.filter((test) => test.state === "skip").length
    const executed = pass + fail + pending + skip
    updateManifest({
      discovered: executed,
      selected: executed,
      executed,
      pass,
      fail,
      pending,
      skip,
      tests
    })
    if (executed === 0) {
      throw new Error(grep
        ? `No tests selected by filter: ${grep}`
        : "No VS Code integration tests were discovered")
    }
  }
  return result
}

const printExecutionSummary = () => {
  const durationSeconds = (manifest.durationMs / 1000).toFixed(3)
  const discovered = manifest.discovered
  const selected = manifest.selected
  const executed = manifest.executed
  const failedTests = (manifest.tests || []).filter((test) => test.state === "fail")
  if (!jsonOnly) {
    console.log(`[${runId}] status=${manifest.status} exitCode=${manifest.exitCode ?? "unknown"} duration=${durationSeconds}s counts(discovered=${discovered},selected=${selected},executed=${executed},pass=${manifest.pass},fail=${manifest.fail},pending=${manifest.pending},skipped=${manifest.skip})`)
    console.log(`[${runId}] report=${path.resolve(runReport)} manifest=${path.resolve(manifestPath)}`)
  }
  if (failedTests.length) {
    for (const test of failedTests.slice(0, 20)) {
      console.error(`[${runId}] failed: ${test.title || test.suite || "unnamed test"}`)
      if (test.suite) console.error(`  suite: ${test.suite}`)
      if (test.source || test.file) console.error(`  source: ${test.source || test.file}`)
      if (test.assertionMessage || test.message || test.failureMessage) console.error(`  assertion: ${test.assertionMessage || test.message || test.failureMessage}`)
      if (test.expected !== undefined) console.error(`  expected: ${typeof test.expected === "string" ? test.expected : JSON.stringify(test.expected)}`)
      if (test.actual !== undefined) console.error(`  actual: ${typeof test.actual === "string" ? test.actual : JSON.stringify(test.actual)}`)
      if (test.location) console.error(`  location: ${test.location}`)
      if (test.stack) console.error(`  stack:\n${test.stack}`)
      if (test.infrastructureFailure) console.error(`  infrastructure: ${test.infrastructureFailure}`)
    }
    if (failedTests.length > 20) console.error(`[${runId}] ${failedTests.length - 20} additional failures omitted; retrieve all details with: npm run test:status -- --status=${runId}`)
  }
  if (manifest.infrastructureErrors.length) {
    for (const error of manifest.infrastructureErrors) console.error(`[${runId}] infrastructure: ${error}`)
  }
}

const cleanup = () => {
  const cleanupStartedAt = Date.now()
  appendHarnessTiming("cleanup_started")
  let cleanupError
  const removed = []
  if (!retainFailed || manifest.status === "passed") {
    try {
      fs.rmSync(runScratch, { recursive: true, force: true })
      removed.push(runScratch)
    } catch (error) {
      cleanupError = error instanceof Error ? error.message : String(error)
      manifest.infrastructureErrors.push(`Cleanup failed: ${cleanupError}`)
    }
  }
  try {
    fs.rmSync(lockPath, { force: true })
  } catch (error) {
    manifest.infrastructureErrors.push(`Lock cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (debugLock) debugLock.release()
  manifest.cleanup = {
    status: cleanupError ? "failed" : "complete",
    removed,
    retained: retainFailed && manifest.status !== "passed",
    errors: cleanupError ? [cleanupError] : []
  }
  appendHarnessTiming("harness_cleanup", { durationMs: Date.now() - cleanupStartedAt, removed: removed.length, status: manifest.cleanup.status })
  manifest.completionTime = now()
  manifest.durationMs = Date.now() - new Date(manifest.startTime).getTime()
  writeJson(manifestPath, manifest)
  writeJson(path.join(partitionedReportRoot, "latest.json"), manifest)
  appendEvent({ time: now(), runId, event: "run_completed", status: manifest.status, cleanup: manifest.cleanup.status })
  printExecutionSummary()
}

let interrupted = false
let activeChild
const onSignal = (signal) => {
  if (interrupted) return
  interrupted = true
  if (activeChild) terminateProcessGroup(activeChild)
  const status = signal === "SIGTERM" ? "cancelled" : "interrupted"
  const exitCode = status === "cancelled" ? 143 : 130
  manifest.infrastructureErrors.push(status === "cancelled" ? `Run cancelled by ${signal}` : `Run interrupted by ${signal}`)
  appendEvent({ time: now(), runId, event: status, signal })
  updateManifest({ status, phase: "cancelling", exitCode })
  cleanup()
  process.exit(exitCode)
}
process.on("SIGINT", () => onSignal("SIGINT"))
process.on("SIGTERM", () => onSignal("SIGTERM"))
process.on("exit", () => {
  if (debugLock) debugLock.release()
})

try {
  let finalExitCode = 0
  let finalSignal
  if (mode === "standalone" || mode === "all") {
    const result = await runStandalone()
    finalExitCode = result.exitCode || 0
    finalSignal = result.signal
  }
  if ((mode === "vscode" || mode === "live" || mode === "all") && finalExitCode === 0) {
    const result = await runVscode()
    finalExitCode = result.exitCode || 0
    finalSignal = result.signal
  }
  manifest.status = finalExitCode === 0 && !finalSignal ? "passed" : "failed"
  manifest.phase = "complete"
  updateManifest({
    status: manifest.status,
    phase: "complete",
    exitCode: finalExitCode || 0,
    fail: finalExitCode === 0 ? manifest.fail : Math.max(manifest.fail, 1)
  })
  cleanup()
  process.exit(finalExitCode || 0)
} catch (error) {
  manifest.status = "failed"
  manifest.phase = "failed"
  manifest.exitCode = 1
  manifest.infrastructureErrors.push(error instanceof Error ? error.message : String(error))
  updateManifest({ status: "failed", phase: "failed", exitCode: 1 })
  cleanup()
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
