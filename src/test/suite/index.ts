import fs from "fs"
import { globSync } from "glob"
import Mocha from "mocha"
import path from "path"

type ResultState = "pass" | "fail" | "pending" | "skip"

type ResultTest = {
  suite: string
  title: string
  state: ResultState
  startTime: string
  completionTime: string
  durationMs: number
  sleepMs?: number
  sleepCount?: number
  assertionMessage?: string
  stack?: string
}

const resultFile =
  process.env.MORIARTY_TEST_RESULTS_FILE ||
  path.resolve(process.cwd(), "test-results", "integration-results.jsonl")
const runManifestFile =
  process.env.MORIARTY_TEST_REPORT_ROOT
    ? path.join(process.env.MORIARTY_TEST_REPORT_ROOT, "run.json")
    : path.resolve(process.cwd(), "test-results", "run.json")

const appendResult = (value: Record<string, unknown>) => 
{
  fs.mkdirSync(path.dirname(resultFile), { recursive: true })
  fs.appendFileSync(resultFile, `${JSON.stringify(value)}\n`)
}

const reportRootDirectory = process.env.MORIARTY_TEST_REPORT_ROOT
  ? path.resolve(process.env.MORIARTY_TEST_REPORT_ROOT)
  : path.resolve(process.cwd(), "test-results")
const timingFile = path.join(reportRootDirectory, "timing.jsonl")
const harnessProcessStartedAt = Date.now()
let suiteStartAt = 0
let mochaLoadedAt = 0

/** Wall-clock diagnostics are never allowed to take a test run down with them. */
const appendTiming = (event: Record<string, unknown>) => 
{
  try 
  {
    fs.mkdirSync(path.dirname(timingFile), { recursive: true })
    fs.appendFileSync(
      timingFile,
      `${JSON.stringify({ time: new Date().toISOString(), elapsedMs: Date.now() - harnessProcessStartedAt, runId: process.env.MORIARTY_TEST_RUN_ID, ...event })}\n`
    )
  } 
  catch 
  {
    // Timing is diagnostic only; a failed write must not disturb results.
  }
}

process.on("exit", () => 
{
  appendTiming({ event: "suite_process_exit", elapsedMs: Date.now() - harnessProcessStartedAt })
})

type HookKind = "before_all" | "before_each" | "after_all" | "after_each" | "other"

const hookKindOf = (title: string): HookKind => 
{
  if (title.startsWith("\"before all\"")) return "before_all"
  if (title.startsWith("\"after all\"")) return "after_all"
  if (title.startsWith("\"before each\"")) return "before_each"
  if (title.startsWith("\"after each\"")) return "after_each"
  return "other"
}

const hookTotals: Record<HookKind, { count: number, ms: number }> = {
  before_all: { count: 0, ms: 0 },
  before_each: { count: 0, ms: 0 },
  after_all: { count: 0, ms: 0 },
  after_each: { count: 0, ms: 0 },
  other: { count: 0, ms: 0 }
}

type Interval = { kind: "hook" | "test", key: string, group: string, suite: string, label: string, startMs: number, endMs: number }

const intervals: Interval[] = []
const openHooks: Array<{ key: string, kind: HookKind, suite: string, title: string, startedAt: number }> = []
const ownerStack: string[] = []

const releaseOwner = (key: string) => 
{
  const index = ownerStack.indexOf(key)
  if (index !== -1) ownerStack.splice(index, 1)
}

// A scheduled wait is recorded as an interval, not as a number. Concurrent waits overlap in wall
// clock, so summing each timer's own wait would report waiting longer than the body actually ran.
type SleepInterval = { owner: string, delayMs: number, startedAt: number, firedAt: number | undefined }

const sleepIntervals: SleepInterval[] = []
const sleepByOwner = new Map<string, SleepInterval[]>()

const recordSleepInterval = (entry: SleepInterval) => 
{
  sleepIntervals.push(entry)
  // An empty owner is the extension host itself; it is indexed so its waits stay retrievable.
  const existing = sleepByOwner.get(entry.owner)
  if (existing) existing.push(entry)
  else sleepByOwner.set(entry.owner, [entry])
}

/** Wall-clock length of the union of intervals, so overlapping waits are counted once. */
const unionMs = (intervals: ReadonlyArray<{ start: number, end: number }>): number => 
{
  const sorted = [...intervals].sort((first, second) => first.start - second.start)
  let total = 0
  let start = 0
  let end = 0
  let open = false
  for (const interval of sorted) 
  {
    if (!open) 
    {
      start = interval.start
      end = interval.end
      open = true
      continue
    }
    if (interval.start > end) 
    {
      total += end - start
      start = interval.start
      end = interval.end
      continue
    }
    if (interval.end > end) end = interval.end
  }
  return open ? total + (end - start) : 0
}

/**
 * Waiting inside one hook or body: only waits that fired before the owner ended, clipped to the
 * owner's own interval. Waits still outstanding when the owner ended are background work.
 */
const ownerWaits = (owner: string, from: number, to: number): { ms: number, count: number, lagMs: number, maxMs: number } => 
{
  const entries = owner ? sleepByOwner.get(owner) ?? [] : []
  const clipped: Array<{ start: number, end: number }> = []
  let count = 0
  let lagMs = 0
  let maxMs = 0
  for (const entry of entries) 
  {
    if (entry.firedAt === undefined || entry.firedAt > to) continue
    const start = Math.max(entry.startedAt, from)
    const end = Math.min(entry.firedAt, to)
    if (end <= start) continue
    clipped.push({ start, end })
    count += 1
    lagMs += entry.firedAt - entry.startedAt - entry.delayMs
    if (entry.firedAt - entry.startedAt > maxMs) maxMs = entry.firedAt - entry.startedAt
  }
  return { ms: unionMs(clipped), count, lagMs, maxMs }
}

const rawSetTimeout = globalThis.setTimeout as unknown as (
  handler: (...args: unknown[]) => void,
  timeout?: number,
  ...rest: unknown[]
) => unknown

/**
 * Every scheduled wait is recorded where it happens, with the hook or test that scheduled it as
 * its owner, so sleeping is separated from work inside a body instead of inferred afterwards.
 */
globalThis.setTimeout = ((handler: (...args: unknown[]) => void, timeout?: number, ...rest: unknown[]) => 
{
  if (typeof handler !== "function") return rawSetTimeout(handler, timeout, ...rest)
  const delayMs = typeof timeout === "number" && timeout > 0 ? timeout : 0
  const owner = ownerStack[ownerStack.length - 1] ?? ""
  const startedAt = Date.now()
  const entry: SleepInterval = { owner, delayMs, startedAt, firedAt: undefined }
  recordSleepInterval(entry)
  return rawSetTimeout((...args: unknown[]) => 
  {
    entry.firedAt = Date.now()
    handler(...args)
  }, timeout, ...rest)
}) as unknown as typeof globalThis.setTimeout

/** Merged hook and test intervals: what the run does not cover is real scheduling gap. */
const coveredMs = (list: Interval[]): number => unionMs(list.map((interval) => ({ start: interval.startMs, end: interval.endMs })))

const updateManifest = (patch: Record<string, unknown>) => 
{
  try 
{
    const manifest = JSON.parse(fs.readFileSync(runManifestFile, "utf8"))
    for (const [key, value] of Object.entries(patch)) manifest[key] = value
    fs.writeFileSync(runManifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
  }
 catch 
{
    // The terminal result remains authoritative if no harness manifest exists.
  }
}

let finalSummary = {
  discovered: 0,
  selected: 0,
  executed: 0,
  pass: 0,
  fail: 0,
  pending: 0,
  skip: 0
}

const finalTests: ResultTest[] = []
const hookFailures: Array<{ suite: string, title: string, assertionMessage?: string, stack?: string }> = []
let mochaSuiteDiscoveredCount = 0

class MoriartyReporter extends Mocha.reporters.Base 
{
  private readonly started = new Map<string, number>()

  public constructor(runner: Mocha.Runner) 
  {
    super(runner)
    runner.on("start", () => 
    {
      mochaSuiteDiscoveredCount = runner.suite?.total() || 0
      suiteStartAt = Date.now()
      appendResult({
        schemaVersion: 1,
        event: "suite_start",
        runId: process.env.MORIARTY_TEST_RUN_ID,
        time: new Date().toISOString()
      })
      appendTiming({ event: "suite_start", elapsedMs: suiteStartAt - harnessProcessStartedAt })
    })
    runner.on("suite", (suite: Mocha.Suite) => 
    {
      if (suite.root) return
      appendResult({
        event: "suite_started",
        suite: suite.fullTitle(),
        time: new Date().toISOString()
      })
      appendTiming({ event: "suite_started", suite: suite.fullTitle(), elapsedMs: Date.now() - harnessProcessStartedAt })
    })
    runner.on("suite end", (suite: Mocha.Suite) => 
    {
      appendTiming({ event: "suite_ended", suite: suite.fullTitle(), elapsedMs: Date.now() - harnessProcessStartedAt })
    })
    runner.on("hook", (hook: Mocha.Hook) => 
    {
      const suite = hook.parent?.fullTitle() || ""
      const title = hook.title
      const startedAt = Date.now()
      const kind = hookKindOf(title)
      const key = `${kind}|${suite}|${title}|${startedAt}`
      openHooks.push({ key, kind, suite, title, startedAt })
      ownerStack.push(key)
      appendTiming({ event: "hook_started", kind, suite, title, elapsedMs: startedAt - harnessProcessStartedAt })
    })
    runner.on("hook end", () => 
    {
      this.closeHook()
    })
    runner.on("test", (test: Mocha.Test) => 
    {
      const key = test.fullTitle()
      this.started.set(key, Date.now())
      ownerStack.push(key)
      appendResult({
        event: "test_started",
        suite: test.parent?.fullTitle() || "",
        title: test.title,
        time: new Date().toISOString()
      })
      appendTiming({ event: "test_started", suite: test.parent?.fullTitle() || "", title: test.title, elapsedMs: Date.now() - harnessProcessStartedAt })
    })
    runner.on("pass", (test: Mocha.Test) => 
    {
      const result = this.record(test, "pass")
      console.log(`  ✔ ${test.fullTitle()} (${result.durationMs}ms)`)
    })
    runner.on("fail", (test: Mocha.Test, error: Error) => 
    {
      if (test.constructor.name === "Hook") 
      {
        // A failed hook is reported without mocha emitting "hook end", so close it here.
        this.closeHook()
        const hookFailure = {
          suite: test.parent?.fullTitle() || "",
          title: test.title,
          assertionMessage: error.message,
          stack: error.stack
        }
        hookFailures.push(hookFailure)
        appendResult({
          schemaVersion: 1,
          event: "hook_failure",
          runId: process.env.MORIARTY_TEST_RUN_ID,
          ...hookFailure
        })
        console.error(`  ! hook failed: ${test.fullTitle()}`)
        console.error(error.stack || error.message)
        return
      }
      this.record(test, "fail", error)
      console.error(`  ✖ ${test.fullTitle()}`)
      console.error(error.stack || error.message)
    })
    runner.on("pending", (test: Mocha.Test) => 
    {
      releaseOwner(test.fullTitle())
      this.record(test, "pending")
      console.log(`  - ${test.fullTitle()}`)
    })
    runner.on("end", () => 
    {
      const tests = [...finalTests]
      const discovered = mochaSuiteDiscoveredCount
      const pass = tests.filter((test) => test.state === "pass").length
      const fail = tests.filter((test) => test.state === "fail").length
      const pending = tests.filter((test) => test.state === "pending").length
      const skip = tests.filter((test) => test.state === "skip").length
      finalSummary = {
        discovered,
        selected: tests.length,
        executed: tests.length,
        pass,
        fail,
        pending,
        skip
      }
      const timing = this.summarizeTiming()
      updateManifest({
        discovered,
        selected: tests.length,
        executed: tests.length,
        pass,
        fail,
        pending,
        skip,
        tests,
        hookFailures,
        timing
      })
      appendResult({
        schemaVersion: 1,
        event: "suite_end",
        runId: process.env.MORIARTY_TEST_RUN_ID,
        time: new Date().toISOString(),
        discovered,
        pass,
        fail,
        pending,
        skip,
        selected: tests.length,
        executed: tests.length
      })
      appendResult({ schemaVersion: 1, event: "timing_summary", runId: process.env.MORIARTY_TEST_RUN_ID, ...timing })
      console.log(`\n  ${pass} passing`)
      if (fail) console.log(`  ${fail} failing`)
      if (pending) console.log(`  ${pending} pending`)
      console.log(this.describeTiming(timing))
    })
  }

  private closeHook(): void 
  {
    const open = openHooks.pop()
    if (!open) return
    releaseOwner(open.key)
    const endMs = Date.now()
    intervals.push({ kind: "hook", key: open.key, group: open.kind, suite: open.suite, label: open.title, startMs: open.startedAt, endMs })
    hookTotals[open.kind].count += 1
    hookTotals[open.kind].ms += endMs - open.startedAt
    appendTiming({ event: "hook_ended", kind: open.kind, suite: open.suite, title: open.title, durationMs: endMs - open.startedAt, elapsedMs: endMs - harnessProcessStartedAt })
  }

  private record(test: Mocha.Test, state: ResultState, error?: Error): ResultTest 
  {
    const fullTitle = test.fullTitle()
    const start = this.started.get(fullTitle) || Date.now()
    const endMs = Date.now()
    releaseOwner(fullTitle)
    intervals.push({ kind: "test", key: fullTitle, group: state, suite: test.parent?.fullTitle() || "", label: test.title, startMs: start, endMs })
    const waits = ownerWaits(fullTitle, start, endMs)
    const durationMs = endMs - start
    const result: ResultTest = {
      suite: test.parent?.fullTitle() || "",
      title: test.title,
      state,
      startTime: new Date(start).toISOString(),
      completionTime: new Date(endMs).toISOString(),
      durationMs,
      sleepMs: waits.ms,
      sleepCount: waits.count,
      assertionMessage: error?.message,
      stack: error?.stack
    }
    finalTests.push(result)
    appendResult({
      schemaVersion: 1,
      event: "test_result",
      runId: process.env.MORIARTY_TEST_RUN_ID,
      ...result
    })
    return result
  }

  private summarizeTiming(): Record<string, unknown> 
  {
    const endMs = Date.now()
    const spanMs = suiteStartAt > 0 ? endMs - suiteStartAt : 0
    const bodyMs = finalTests.reduce((sum, test) => sum + test.durationMs, 0)
    const hookMs = Object.values(hookTotals).reduce((sum, totals) => sum + totals.ms, 0)
    const hookCount = Object.values(hookTotals).reduce((sum, totals) => sum + totals.count, 0)
    const covered = coveredMs(intervals)
    // Waits inside hooks and bodies, measured as a union so overlapping waits count once.
    let attributedWaitMs = 0
    let attributedWaitCount = 0
    let attributedLagMs = 0
    let attributedMaxMs = 0
    for (const interval of intervals) 
    {
      const waits = ownerWaits(interval.key, interval.startMs, interval.endMs)
      attributedWaitMs += waits.ms
      attributedWaitCount += waits.count
      attributedLagMs += waits.lagMs
      if (waits.maxMs > attributedMaxMs) attributedMaxMs = waits.maxMs
    }
    const hostWaits = ownerWaits("", 0, endMs)
    const firedOwned = sleepIntervals.filter((entry) => entry.owner && entry.firedAt !== undefined)
    const deferredCount = firedOwned.length - attributedWaitCount
    const deferredMs = unionMs(firedOwned.map((entry) => ({ start: entry.startedAt, end: entry.firedAt as number })))
    const outstandingCount = sleepIntervals.filter((entry) => entry.firedAt === undefined).length
    const bySuite = new Map<string, { tests: number, bodyMs: number, hooks: number, hookMs: number, sleepMs: number, slowestMs: number }>()
    for (const interval of intervals) 
    {
      const entry = bySuite.get(interval.suite) ?? { tests: 0, bodyMs: 0, hooks: 0, hookMs: 0, sleepMs: 0, slowestMs: 0 }
      bySuite.set(interval.suite, entry)
      const durationMs = interval.endMs - interval.startMs
      if (interval.kind === "test") 
      {
        entry.tests += 1
        entry.bodyMs += durationMs
        if (durationMs > entry.slowestMs) entry.slowestMs = durationMs
      } 
      else 
      {
        entry.hooks += 1
        entry.hookMs += durationMs
      }
      const waits = ownerWaits(interval.key, interval.startMs, interval.endMs)
      entry.sleepMs += waits.ms
    }
    const suites = [...bySuite.entries()]
      .map(([suite, entry]) => ({ suite, ...entry }))
      .sort((first, second) => second.bodyMs - first.bodyMs)
    const slowest = [...finalTests]
      .sort((first, second) => second.durationMs - first.durationMs)
      .slice(0, 20)
      .map((test) => ({ suite: test.suite, title: test.title, state: test.state, durationMs: test.durationMs, sleepMs: test.sleepMs ?? 0, sleepCount: test.sleepCount ?? 0 }))
    return {
      processStartedAt: new Date(harnessProcessStartedAt).toISOString(),
      suiteStartAt: suiteStartAt > 0 ? new Date(suiteStartAt).toISOString() : undefined,
      suiteEndAt: new Date(endMs).toISOString(),
      initializationMs: mochaLoadedAt > 0 ? mochaLoadedAt - harnessProcessStartedAt : 0,
      spanMs,
      bodyMs,
      hookMs,
      hookCount,
      hooks: hookTotals,
      coveredMs: covered,
      schedulingGapMs: Math.max(0, spanMs - covered),
      sleep: {
        attributedMs: attributedWaitMs,
        count: attributedWaitCount,
        hostMs: hostWaits.ms,
        hostCount: hostWaits.count,
        deferredMs,
        deferredCount,
        outstandingCount,
        lagMs: attributedLagMs + hostWaits.lagMs,
        maxMs: Math.max(attributedMaxMs, hostWaits.maxMs)
      },
      tests: finalTests.length,
      suites,
      slowest
    }
  }

  private describeTiming(timing: Record<string, unknown>): string 
  {
    const seconds = (value: unknown) => `${(Number(value) / 1000).toFixed(3)}s`
    return [
      `  wall-clock: initialization=${seconds(timing.initializationMs)} hooks=${seconds(timing.hookMs)} bodies=${seconds(timing.bodyMs)} uncovered=${seconds(timing.schedulingGapMs)} scheduled-waits=${seconds((timing.sleep as { attributedMs: number }).attributedMs)}`,
      `  span=${seconds(timing.spanMs)} tests=${timing.tests} hooks=${timing.hookCount}`
    ].join("\n")
  }
}

export function run(): Promise<void> 
{
  return new Promise((resolve, reject) => 
{
    try 
{
      finalTests.length = 0
      hookFailures.length = 0
      const mocha = new Mocha({ ui: "tdd", reporter: MoriartyReporter })
      const argvGrep = process.argv.find((arg) => arg.startsWith("--grep="))?.slice("--grep=".length)
      const grep = process.env.MORIARTY_TEST_GREP?.trim() || argvGrep?.trim()
      if (grep) mocha.grep(grep)
      const testsRoot = path.resolve(__dirname, "..")

      const fileSelection = (process.env.MORIARTY_TEST_FILES || "")
        .split(",")
        .map((file) => file.trim())
        .filter(Boolean)
      const allFiles = globSync("**/*.test.js", { cwd: testsRoot })
      const files = fileSelection.length
        ? allFiles.filter((file) => fileSelection.some((selected) => 
{
            const normalized = selected.replace(/\\/g, "/")
            return file === normalized ||
              file.endsWith(`/${normalized.replace(/^\.\//, "")}`) ||
              path.basename(file).replace(/\.test\.js$/, "") ===
                path.basename(normalized).replace(/\.test\.ts$/, "").replace(/\.test\.js$/, "")
          }))
        : allFiles

      files.forEach((file) => mocha.addFile(path.resolve(testsRoot, file)))

      mochaLoadedAt = Date.now()
      appendTiming({ event: "mocha_files_loaded", files: files.length, discovered: allFiles.length, elapsedMs: mochaLoadedAt - harnessProcessStartedAt })
      mocha.run(() => 
{
        const runReturnedAt = Date.now()
        appendTiming({ event: "mocha_run_returned", elapsedMs: runReturnedAt - harnessProcessStartedAt })
        const summary = finalSummary
        updateManifest({
          discovered: summary.discovered,
          selected: summary.selected,
          executed: summary.executed,
          pass: summary.pass,
          fail: summary.fail,
          pending: summary.pending,
          skip: summary.skip,
          tests: [...finalTests],
          hookFailures
        })
        if (summary.selected === 0) 
{
          const message = grep
            ? `No tests selected by filter: ${grep}`
            : "No tests were discovered"
          appendResult({
            schemaVersion: 1,
            event: "selection_error",
            runId: process.env.MORIARTY_TEST_RUN_ID,
            message
          })
          reject(new Error(message))
          return
        }
        if (summary.fail > 0 || hookFailures.length > 0) 
{
          const failureCount = summary.fail + hookFailures.length
          reject(new Error(`${failureCount} test or hook failures. See ${resultFile}`))
        }
 else 
{
          resolve()
        }
      })
    }
 catch (err) 
{
      console.error(err)
      reject(err)
    }
  })
}
