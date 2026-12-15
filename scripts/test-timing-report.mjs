import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repositoryRoot = path.resolve(scriptDir, "..")
const args = process.argv.slice(2)

const optionValue = (name) => 
{
  const equals = args.find((arg) => arg.startsWith(`--${name}=`))
  if (equals) return equals.slice(name.length + 3)
  const direct = args.find((arg) => arg === `--${name}`)
  if (direct) return args[args.indexOf(direct) + 1]
  return undefined
}

const hasOption = (name) => args.includes(`--${name}`)
const jsonOnly = hasOption("json")
const topSuites = Number(optionValue("top") || "10")
const topTests = Number(optionValue("top-tests") || "10")
const positional = args.filter((arg) => !arg.startsWith("--"))

const readJsonl = (file) => 
{
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => 
    {
      try 
      {
        return JSON.parse(line)
      } 
      catch 
      {
        return undefined
      }
    })
    .filter(Boolean)
}

const readJson = (file) => 
{
  try 
  {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } 
  catch 
  {
    return undefined
  }
}

const resolveRunDirectory = () => 
{
  const given = positional[0] || optionValue("run") || optionValue("status")
  if (given) 
  {
    if (fs.existsSync(given) && fs.statSync(given).isDirectory()) return path.resolve(given)
    const partitioned = fs.readdirSync(path.join(repositoryRoot, "test-results"))
      .filter((entry) => fs.existsSync(path.join(repositoryRoot, "test-results", entry, given)))
    for (const partition of partitioned) 
    {
      const directory = path.join(repositoryRoot, "test-results", partition, given)
      if (fs.existsSync(directory)) return directory
    }
    if (fs.existsSync(path.join(repositoryRoot, "test-results", given))) return path.join(repositoryRoot, "test-results", given)
    throw new Error(`No test run directory found for ${given}`)
  }
  const partitions = fs.existsSync(path.join(repositoryRoot, "test-results"))
    ? fs.readdirSync(path.join(repositoryRoot, "test-results")).filter((entry) => entry !== "latest.json")
    : []
  let newest
  let newestMtime = -1
  for (const partition of partitions) 
  {
    const partitionPath = path.join(repositoryRoot, "test-results", partition)
    if (!fs.statSync(partitionPath).isDirectory()) continue
    for (const run of fs.readdirSync(partitionPath)) 
    {
      const directory = path.join(partitionPath, run)
      if (!fs.existsSync(path.join(directory, "run.json"))) continue
      const mtime = fs.statSync(directory).mtimeMs
      if (mtime > newestMtime) 
      {
        newestMtime = mtime
        newest = directory
      }
    }
  }
  if (!newest) throw new Error("No retained test run found under test-results")
  return newest
}

const runDirectory = resolveRunDirectory()
const manifest = readJson(path.join(runDirectory, "run.json"))
const harnessTiming = readJsonl(path.join(runDirectory, "timing-harness.jsonl"))
const launcherTiming = readJsonl(path.join(runDirectory, "timing-launcher.jsonl"))
const suiteTiming = readJsonl(path.join(runDirectory, "timing.jsonl"))
// Test bodies are recorded in the results log, not the timing log, so derivation reads both.
const integrationResults = readJsonl(path.join(runDirectory, "integration-results.jsonl"))
const suiteEvents = [...suiteTiming, ...integrationResults.filter((event) => event.event === "test_result")]
// The event log carries every hook and test interval on its own, so the breakdown can be derived
// from it even when the manifest never received the summary. Waits need per-timer records and are
// reported as unavailable in that case rather than guessed.
const hookKinds = ["before_all", "before_each", "after_all", "after_each", "other"]

const deriveSuiteSummary = (events) => 
{
  const start = events.find((event) => event.event === "suite_start")
  const results = events.filter((event) => event.event === "test_result")
  const last = events.at(-1)
  if (!start || !results.length) return undefined
  const parse = (value) => Date.parse(value)
  // The two logs are concatenated, so the last element is not necessarily the run's end. The span
  // runs from suite start to the latest observed activity across both logs.
  // Result lines carry startTime and completionTime rather than time, so an unparseable stamp is
  // treated as absent instead of letting NaN poison the maximum.
  const stampedMs = (event) => 
  {
    const value = parse(event.time)
    return Number.isFinite(value) ? value : 0
  }
  const latestObservedMs = events.reduce((latest, event) => Math.max(latest, stampedMs(event)), 0)
  const hooks = Object.fromEntries(hookKinds.map((kind) => [kind, { count: 0, ms: 0 }]))
  const intervals = []
  for (const event of events) 
  {
    if (event.event === "hook_ended") 
    {
      const kind = hookKinds.includes(event.kind) ? event.kind : "other"
      hooks[kind].count += 1
      hooks[kind].ms += event.durationMs
      intervals.push({ kind: "hook", key: `${kind}|${event.suite}|${event.title}`, suite: event.suite ?? "", label: event.title ?? "", startMs: parse(event.time) - event.durationMs, endMs: parse(event.time) })
      continue
    }
    if (event.event === "test_result") 
      intervals.push({ kind: "test", key: `test|${event.suite}|${event.title}`, suite: event.suite ?? "", label: event.title ?? "", startMs: parse(event.startTime), endMs: parse(event.completionTime), sleepMs: event.sleepMs, sleepCount: event.sleepCount, state: event.state })
  }
  const spanMs = Math.max(latestObservedMs, ...intervals.map((interval) => interval.endMs)) - parse(start.time)
  const union = (list) => 
  {
    const sorted = [...list].sort((first, second) => first.startMs - second.startMs)
    let total = 0
    let cursorStart = 0
    let cursorEnd = 0
    let open = false
    for (const interval of sorted) 
    {
      if (!open) 
      {
        cursorStart = interval.startMs
        cursorEnd = interval.endMs
        open = true
        continue
      }
      if (interval.startMs > cursorEnd) 
      {
        total += cursorEnd - cursorStart
        cursorStart = interval.startMs
        cursorEnd = interval.endMs
        continue
      }
      if (interval.endMs > cursorEnd) cursorEnd = interval.endMs
    }
    return open ? total + (cursorEnd - cursorStart) : 0
  }
  const covered = union(intervals)
  const testIntervals = intervals.filter((interval) => interval.kind === "test")
  const bodyMs = testIntervals.reduce((sum, interval) => sum + (interval.endMs - interval.startMs), 0)
  const hookMs = hookKinds.reduce((sum, kind) => sum + hooks[kind].ms, 0)
  const hookCount = hookKinds.reduce((sum, kind) => sum + hooks[kind].count, 0)
  const bySuite = new Map()
  for (const interval of intervals) 
  {
    const suite = interval.suite
    const entry = bySuite.get(suite) ?? { tests: 0, bodyMs: 0, hooks: 0, hookMs: 0, sleepMs: 0, slowestMs: 0 }
    bySuite.set(suite, entry)
    const durationMs = interval.endMs - interval.startMs
    if (interval.kind === "test") 
    {
      entry.tests += 1
      entry.bodyMs += durationMs
      entry.sleepMs += interval.sleepMs ?? 0
      if (durationMs > entry.slowestMs) entry.slowestMs = durationMs
    } 
    else 
    {
      entry.hooks += 1
      entry.hookMs += durationMs
    }
  }
  return {
    spanMs,
    initializationMs: start.elapsedMs ?? 0,
    bodyMs,
    hookMs,
    hookCount,
    hooks,
    coveredMs: covered,
    schedulingGapMs: Math.max(0, spanMs - covered),
    tests: testIntervals.length,
    suites: [...bySuite.entries()].map(([suite, entry]) => ({ suite, ...entry })).sort((first, second) => second.bodyMs - first.bodyMs),
    slowest: testIntervals
      .sort((first, second) => (second.endMs - second.startMs) - (first.endMs - first.startMs))
      .slice(0, 20)
      .map((interval) => ({ suite: interval.suite, title: interval.label, state: interval.state ?? "", durationMs: interval.endMs - interval.startMs, sleepMs: interval.sleepMs, sleepCount: interval.sleepCount })),
    sleep: {
      attributedMs: testIntervals.reduce((sum, interval) => sum + (interval.sleepMs ?? 0), 0),
      count: testIntervals.reduce((sum, interval) => sum + (interval.sleepCount ?? 0), 0),
      hostMs: 0,
      hostCount: 0,
      deferredMs: 0,
      deferredCount: 0,
      maxMs: testIntervals.reduce((largest, interval) => Math.max(largest, interval.sleepMs ?? 0), 0),
      lagMs: 0
    },
    waitsUnavailable: !events.some((event) => event.event === "timing_summary")
  }
}

const suiteSummary = manifest?.timing ?? deriveSuiteSummary(suiteEvents)

const elapsedOf = (events, phase) => events.find((event) => event.phase === phase)?.elapsedMs
const lastElapsed = (events, phase) => 
{
  const matches = events.filter((event) => event.phase === phase)
  return matches.length ? matches[matches.length - 1].elapsedMs : undefined
}

const seconds = (value) => 
{
  if (value === undefined || value === null) return "n/a"
  return `${(Number(value) / 1000).toFixed(3)}s`
}

const percent = (part, whole) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "n/a")

const harnessStart = harnessTiming[0]?.elapsedMs ?? 0
const harnessEnd = lastElapsed(harnessTiming, "harness_process_exit") ?? harnessTiming.at(-1)?.elapsedMs ?? 0
const totalWallClockMs = harnessEnd - harnessStart

const phases = harnessTiming.filter((event) => event.phase === "phase_finished")

// These launcher phases run sequentially, so each duration is the gap between its own end and
// the end of the phase before it; reporting a raw elapsed value would double count what came earlier.
const launcherRunFinished = launcherTiming.find((event) => event.phase === "electron_run_finished")
const launcherRunMs = launcherRunFinished?.runMs
const launcherCleanupFinishedMs = lastElapsed(launcherTiming, "cleanup_finished")
const launcherExitMs = lastElapsed(launcherTiming, "launcher_process_exit")
const launcherBootstrapMs = elapsedOf(launcherTiming, "electron_launch_started")
const launcherCleanupMs = launcherCleanupFinishedMs !== undefined && launcherRunFinished?.elapsedMs !== undefined
  ? launcherCleanupFinishedMs - launcherRunFinished.elapsedMs
  : undefined
const launcherShutdownMs = launcherExitMs !== undefined && launcherCleanupFinishedMs !== undefined
  ? launcherExitMs - launcherCleanupFinishedMs
  : undefined

const scheduledWaits = suiteSummary?.sleep ?? {}
const bodyMs = suiteSummary?.bodyMs ?? 0
const hookMs = suiteSummary?.hookMs ?? 0
const coveredMs = suiteSummary?.coveredMs ?? 0
const schedulingGapMs = suiteSummary?.schedulingGapMs ?? 0
const mochaSpanMs = suiteSummary?.spanMs ?? 0
const initializationMs = suiteSummary?.initializationMs ?? 0

const attributedSleepMs = scheduledWaits.attributedMs ?? 0
const hostSleepMs = scheduledWaits.hostMs ?? 0
const deferredSleepMs = scheduledWaits.deferredMs ?? 0
const waitLagMs = scheduledWaits.lagMs ?? 0
// Waiting inside a body and hook is what makes them slow; deferred waits are background timers
// scheduled during a test that fire after it ended, so they are reported apart from body time.
const busyMs = Math.max(0, bodyMs + hookMs - attributedSleepMs)

// Static budget of the artificial delays the suites schedule themselves, so measured waiting
// can be compared against what the test sources ask for rather than guessed at.
const suiteSourceDirectory = path.join(repositoryRoot, "src", "test", "suite")
const staticDelays = (() => 
{
  if (!fs.existsSync(suiteSourceDirectory)) return { sleeps: 0, sleepMs: 0, polls: 0, pollBudgetMs: 0, files: 0 }
  const files = fs.readdirSync(suiteSourceDirectory).filter((file) => file.endsWith(".test.ts"))
  let sleeps = 0
  let sleepMs = 0
  let polls = 0
  let pollBudgetMs = 0
  for (const file of files) 
  {
    const text = fs.readFileSync(path.join(suiteSourceDirectory, file), "utf8")
    for (const match of text.matchAll(/setTimeout\(\s*resolve\s*,\s*([0-9_]+)/g)) 
    {
      sleeps += 1
      sleepMs += Number(match[1].replace(/_/g, ""))
    }
    for (const match of text.matchAll(/attempt\s*<\s*([0-9_]+)[\s\S]{0,200}?setTimeout\(resolve,\s*([0-9_]+)/g)) 
    {
      polls += 1
      pollBudgetMs += Number(match[1].replace(/_/g, "")) * Number(match[2].replace(/_/g, ""))
    }
  }
  return { sleeps, sleepMs, polls, pollBudgetMs, files: files.length }
})()

const hookBreakdown = suiteSummary?.hooks ?? {}
const suiteRows = (suiteSummary?.suites ?? []).slice(0, topSuites)
const slowestRows = (suiteSummary?.slowest ?? []).slice(0, topTests)

// Artificial delay is the delay the suites themselves ask for, which is a bounded upper bound.
// Pending-timer coverage is reported separately and deliberately not treated as idle time: the
// workspace index re-arms a 250 ms debounce on every watcher event, so its pending intervals run
// together across a whole scan even while real work is happening.
const declaredArtificialMs = staticDelays.sleepMs + staticDelays.pollBudgetMs

const classification = 
{
  artificial: 
  {
    label: "declared artificial delay (sleeps and polling budget)",
    ms: declaredArtificialMs,
    detail: `${staticDelays.sleeps} explicit sleeps plus ${staticDelays.polls} polling loops`,
    observedTimerCoverageMs: attributedSleepMs + hostSleepMs,
    extraLagMs: waitLagMs
  },
  computational: 
  {
    label: "hook and body time not asked for as delay",
    ms: Math.max(0, bodyMs + hookMs - declaredArtificialMs),
    detail: "index scans, SQLite writes, editor IPC and assertions"
  },
  scheduling: 
  {
    label: "wall clock inside no hook and no body",
    ms: schedulingGapMs,
    detail: "mocha transitions between suites and files"
  },
  process: 
  {
    label: "process startup and shutdown",
    ms: phases.reduce((sum, phase) => sum + (phase.firstOutputMs ?? 0), 0),
    detail: "spawn to first child output"
  }
}

const report = 
{
  runDirectory,
  runId: manifest?.runId,
  sourceRevision: manifest?.sourceRevision,
  status: manifest?.status,
  exitCode: manifest?.exitCode,
  counts: 
  {
    discovered: manifest?.discovered,
    executed: manifest?.executed,
    pass: manifest?.pass,
    fail: manifest?.fail,
    tests: suiteSummary?.tests ?? 0,
    hooks: suiteSummary?.hookCount ?? 0
  },
  wallClock: 
  {
    harnessTotalMs: totalWallClockMs,
    harnessPhases: phases.map((phase) => ({ phase: phase.phase, durationMs: phase.durationMs, firstOutputMs: phase.firstOutputMs, exitCode: phase.exitCode })),
    launcher: 
    {
      bootstrapMs: launcherBootstrapMs,
      electronRunMs: launcherRunMs,
      cleanupMs: launcherCleanupMs,
      shutdownMs: launcherShutdownMs
    },
    mocha: 
    {
      spanMs: mochaSpanMs,
      initializationMs,
      hookMs,
      hooks: hookBreakdown,
      bodyMs,
      coveredMs,
      schedulingGapMs
    }
  },
  waits: 
  {
    testOwnedMs: attributedSleepMs,
    testOwnedCount: scheduledWaits.count ?? 0,
    hostMs: hostSleepMs,
    hostCount: scheduledWaits.hostCount ?? 0,
    deferredMs: deferredSleepMs,
    deferredCount: scheduledWaits.deferredCount ?? 0,
    maxMs: scheduledWaits.maxMs ?? 0,
    lagMs: waitLagMs,
    staticBudget: staticDelays
  },
  breakdown: classification,
  suites: suiteRows,
  slowestTests: slowestRows
}

if (jsonOnly) 
{
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

console.log(`Run ${report.runId ?? "unknown"} (${report.status ?? "unknown"}, exit ${report.exitCode ?? "unknown"})`)
console.log(`Directory ${runDirectory}`)
console.log(`Counts: executed=${report.counts.executed} pass=${report.counts.pass} fail=${report.counts.fail} tests=${report.counts.tests} hooks=${report.counts.hooks}`)
console.log("")
console.log("Wall clock, outer to inner")
console.log(`  harness total            ${seconds(totalWallClockMs).padStart(10)}  100.0%`)
for (const phase of report.wallClock.harnessPhases) 
{
  console.log(`    phase ${phase.phase.padEnd(20)} ${seconds(phase.durationMs).padStart(10)}  ${percent(phase.durationMs, totalWallClockMs)}  first output ${seconds(phase.firstOutputMs)}  exit ${phase.exitCode}`)
}
const launcher = report.wallClock.launcher
console.log(`    launcher bootstrap      ${seconds(launcher.bootstrapMs).padStart(10)}  ${percent(launcher.bootstrapMs, totalWallClockMs)}  fixture and provider preparation before Electron starts`)
console.log(`    electron run            ${seconds(launcher.electronRunMs).padStart(10)}  ${percent(launcher.electronRunMs, totalWallClockMs)}  runTests() await`)
console.log(`    launcher cleanup        ${seconds(launcher.cleanupMs).padStart(10)}  ${percent(launcher.cleanupMs, totalWallClockMs)}  manifest refresh and scratch cleanup`)
console.log(`    launcher shutdown       ${seconds(launcher.shutdownMs).padStart(10)}  ${percent(launcher.shutdownMs, totalWallClockMs)}  process exit after cleanup`)
console.log("")
console.log("Mocha wall clock")
console.log(`  span                      ${seconds(mochaSpanMs).padStart(10)}  ${percent(mochaSpanMs, totalWallClockMs)}`)
console.log(`  initialization            ${seconds(initializationMs).padStart(10)}  ${percent(initializationMs, mochaSpanMs)}  module load, glob and file registration`)
console.log(`  hooks                     ${seconds(hookMs).padStart(10)}  ${percent(hookMs, mochaSpanMs)}`)
for (const [kind, totals] of Object.entries(hookBreakdown)) 
{
  if (!totals?.count) continue
  console.log(`    ${kind.padEnd(14)}       ${seconds(totals.ms).padStart(10)}  ${percent(totals.ms, mochaSpanMs)}  ${totals.count} hooks`)
}
console.log(`  test bodies               ${seconds(bodyMs).padStart(10)}  ${percent(bodyMs, mochaSpanMs)}`)
console.log(`  covered by hooks+bodies   ${seconds(coveredMs).padStart(10)}  ${percent(coveredMs, mochaSpanMs)}`)
console.log(`  scheduling gap            ${seconds(schedulingGapMs).padStart(10)}  ${percent(schedulingGapMs, mochaSpanMs)}  wall clock inside neither a hook nor a body`)
console.log("")
console.log("Asynchronous waits observed inside hooks and bodies")
console.log(`  timer-pending coverage    ${seconds(attributedSleepMs + hostSleepMs).padStart(10)}  ${percent(attributedSleepMs + hostSleepMs, bodyMs + hookMs)}  NOT idle time: a debounce re-armed on every event keeps its interval running together`)
console.log(`    test-owned              ${seconds(attributedSleepMs).padStart(10)}  ${scheduledWaits.count ?? 0} timers fired while their hook or body was still active`)
console.log(`    host                    ${seconds(hostSleepMs).padStart(10)}  ${scheduledWaits.hostCount ?? 0} timers with no hook or body at all`)
console.log(`    deferred                ${seconds(deferredSleepMs).padStart(10)}  ${scheduledWaits.deferredCount ?? 0} timers scheduled during a test that fired after it ended; background work, not body time`)
console.log(`    extra lag               ${seconds(waitLagMs).padStart(10)}  ${percent(waitLagMs, attributedSleepMs + hostSleepMs + deferredSleepMs)}  wall clock beyond the requested delay: event-loop contention`)
console.log(`    longest single wait     ${seconds(scheduledWaits.maxMs ?? 0).padStart(10)}`)
console.log(`  work not asked for as delay ${seconds(busyMs).padStart(10)}  ${percent(busyMs, bodyMs + hookMs)}  scans, SQLite, editor IPC and assertions`)
console.log("")
console.log("Artificial delay the suites declare")
console.log(`  explicit sleeps           ${staticDelays.sleeps} occurrences, ${seconds(staticDelays.sleepMs)} if each fires once`)
console.log(`  polling loops             ${staticDelays.polls} loops, worst case ${seconds(staticDelays.pollBudgetMs)}`)
console.log(`  declared total            ${seconds(declaredArtificialMs).padStart(10)}  ${percent(declaredArtificialMs, mochaSpanMs)}  upper bound on time spent deliberately waiting`)
console.log("")
console.log("Classification")
for (const entry of Object.values(classification)) 
{
  console.log(`  ${entry.label.padEnd(46)} ${seconds(entry.ms).padStart(10)}  ${percent(entry.ms, totalWallClockMs)}  ${entry.detail}`)
}
console.log("")
console.log(`Largest suites by body time (top ${suiteRows.length})`)
for (const row of suiteRows) 
{
  console.log(`  ${String(Math.round(row.bodyMs)).padStart(9)}ms body  ${String(row.tests).padStart(4)} tests  ${String(Math.round(row.hookMs)).padStart(8)}ms hooks  ${String(Math.round(row.sleepMs)).padStart(8)}ms waiting  slowest ${String(Math.round(row.slowestMs)).padStart(7)}ms  ${row.suite}`)
}
console.log("")
console.log(`Slowest tests (top ${slowestRows.length})`)
for (const row of slowestRows) 
{
  const waiting = percent(row.sleepMs, row.durationMs)
  console.log(`  ${String(row.durationMs).padStart(8)}ms  waited ${String(row.sleepMs).padStart(8)}ms (${waiting})  ${row.state}  ${row.suite} :: ${row.title}`)
}