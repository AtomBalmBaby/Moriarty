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
      appendResult({
        schemaVersion: 1,
        event: "suite_start",
        runId: process.env.MORIARTY_TEST_RUN_ID,
        time: new Date().toISOString()
      })
    })
    runner.on("suite", (suite: Mocha.Suite) => 
{
      if (suite.root) return
      appendResult({
        event: "suite_started",
        suite: suite.fullTitle(),
        time: new Date().toISOString()
      })
    })
    runner.on("test", (test: Mocha.Test) => 
{
      const key = test.fullTitle()
      this.started.set(key, Date.now())
      appendResult({
        event: "test_started",
        suite: test.parent?.fullTitle() || "",
        title: test.title,
        time: new Date().toISOString()
      })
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
      updateManifest({
        discovered,
        selected: tests.length,
        executed: tests.length,
        pass,
        fail,
        pending,
        skip,
        tests,
        hookFailures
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
      console.log(`\n  ${pass} passing`)
      if (fail) console.log(`  ${fail} failing`)
      if (pending) console.log(`  ${pending} pending`)
    })
  }

  private record(test: Mocha.Test, state: ResultState, error?: Error): ResultTest 
{
    const fullTitle = test.fullTitle()
    const start = this.started.get(fullTitle) || Date.now()
    const durationMs = Date.now() - start
    const result: ResultTest = {
      suite: test.parent?.fullTitle() || "",
      title: test.title,
      state,
      startTime: new Date(start).toISOString(),
      completionTime: new Date().toISOString(),
      durationMs,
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

      mocha.run(() => 
{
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
