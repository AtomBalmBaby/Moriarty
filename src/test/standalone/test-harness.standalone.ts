import assert from "assert"
import { spawn, spawnSync } from "child_process"
import fs from "fs"
import { test } from "node:test"
import os from "os"
import path from "path"

const repositoryRoot = path.resolve(__dirname, "../../..")
const harness = path.join(repositoryRoot, "scripts/test-harness.mjs")

test("test harness lists standalone and VS Code inventories", () => 
{
  const result = spawnSync(process.execPath, [harness, "--list"], {
    cwd: repositoryRoot,
    encoding: "utf8"
  })
  assert.strictEqual(result.status, 0, result.stderr)
  const inventory = JSON.parse(result.stdout)
  assert.ok(inventory.standalone.files >= 1)
  assert.ok(inventory.integration.files >= 1)
})

test("VS Code runner rejects missing and invalid provider fixtures", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-harness-provider-"))
  const runner = path.join(repositoryRoot, "out-test/test/runTest.js")
  try 
{
    const missing = spawnSync(process.execPath, [runner], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        MORIARTY_TEST_LOCKED: "1",
        MORIARTY_TEST_SCRATCH_ROOT: root,
        MORIARTY_TEST_REPORT_ROOT: root,
        MORIARTY_DEV_PROVIDERS_FILE: path.join(root, "missing.json")
      }
    })

    assert.strictEqual(missing.status, 1)
    assert.match(`${missing.stdout}\n${missing.stderr}`, /missing provider fixture/)

    const invalid = path.join(root, "invalid.json")
    fs.writeFileSync(invalid, JSON.stringify({ broken: { label: "broken" } }))
    const bad = spawnSync(process.execPath, [runner], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        MORIARTY_TEST_LOCKED: "1",
        MORIARTY_TEST_SCRATCH_ROOT: root,
        MORIARTY_TEST_REPORT_ROOT: root,
        MORIARTY_DEV_PROVIDERS_FILE: invalid
      }
    })
    assert.strictEqual(bad.status, 1)
    assert.match(`${bad.stdout}\n${bad.stderr}`, /Invalid development provider fixture/)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("shared debug lock rejects concurrent acquisition across worktrees", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-pid-lock-"))
  const lockFile = path.join(root, "moriarty_debug.pid")
  const lockModule = path.join(repositoryRoot, "scripts/moriarty-debug-lock.mjs")
  const first = fs.mkdtempSync(path.join(root, "first-worktree-"))
  const second = fs.mkdtempSync(path.join(root, "second-worktree-"))
  try 
{
    const probe = `
      import { MoriartyDebugLock } from "file://${lockModule}"
      const result = new MoriartyDebugLock({
        repositoryRoot: process.argv[1],
        operation: process.argv[2],
        lockPath: process.argv[3]
      }).acquire()
      process.stdout.write(JSON.stringify(result))
    `
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `
      import { MoriartyDebugLock } from "file://${lockModule}"
      const lock = new MoriartyDebugLock({ repositoryRoot: process.argv[1], operation: "standalone tests", lockPath: process.argv[2] })
      const result = lock.acquire()
      process.stdout.write(JSON.stringify(result))
      setInterval(() => {}, 1000)
    `, first, lockFile], { stdio: ["ignore", "pipe", "pipe"] })
    await new Promise<void>((resolve, reject) => 
{
      holder.stdout.once("data", (chunk) => 
{
        if (JSON.parse(chunk.toString()).ok) resolve()
        else reject(new Error(chunk.toString()))
      })
      holder.once("error", reject)
    })

    const secondResult = spawnSync(process.execPath, ["--input-type=module", "-e", probe, second, "VS Code tests", lockFile], { encoding: "utf8" })
    assert.strictEqual(secondResult.status, 0, secondResult.stderr)
    const blocked = JSON.parse(secondResult.stdout)
    assert.equal(blocked.locked, true)
    assert.match(blocked.message, /standalone tests/)
    assert.match(blocked.message, /PID \d+/)
    holder.kill("SIGTERM")
    await new Promise<void>((resolve) => holder.once("close", () => resolve()))
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("shared debug lock recovers stale and reused-PID locks", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-pid-stale-"))
  const lockFile = path.join(root, "moriarty_debug.pid")
  const lockModule = path.join(repositoryRoot, "scripts/moriarty-debug-lock.mjs")
  try 
{
    fs.writeFileSync(lockFile, JSON.stringify({
      pid: 999999,
      processIdentity: "linux:definitely-stale",
      ownerToken: "stale",
      projectName: "stale-project",
      operation: "stale operation"
    }))
    const staleProbe = `
      import { MoriartyDebugLock } from "file://${lockModule}"
      const lock = new MoriartyDebugLock({ repositoryRoot: process.argv[1], operation: "fresh operation", lockPath: process.argv[2] })
      process.stdout.write(JSON.stringify(lock.acquire()))
    `
    const stale = spawnSync(process.execPath, ["--input-type=module", "-e", staleProbe, root, lockFile], { encoding: "utf8" })
    assert.equal(JSON.parse(stale.stdout).ok, true)

    fs.writeFileSync(lockFile, JSON.stringify({
      pid: process.pid,
      processIdentity: "reused-pid:not-this-process",
      ownerToken: "reused",
      projectName: "reused-project",
      operation: "reused operation"
    }))
    const reused = spawnSync(process.execPath, ["--input-type=module", "-e", staleProbe, root, lockFile], { encoding: "utf8" })
    assert.equal(JSON.parse(reused.stdout).ok, true)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("shared debug lock releases normally and only releases its owner", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-pid-owner-"))
  const lockFile = path.join(root, "moriarty_debug.pid")
  const lockModule = path.join(repositoryRoot, "scripts/moriarty-debug-lock.mjs")
  try 
{
    const probe = `
      import fs from "node:fs"
      import { MoriartyDebugLock } from "file://${lockModule}"
      const lock = new MoriartyDebugLock({ repositoryRoot: process.argv[1], operation: process.argv[2], lockPath: process.argv[3] })
      const result = lock.acquire()
      if (process.argv[4] === "release") lock.release()
      process.stdout.write(JSON.stringify({ result, held: fs.existsSync(process.argv[3]) }))
    `
    const owner = spawnSync(process.execPath, ["--input-type=module", "-e", probe, root, "owner operation", lockFile, "release"], { encoding: "utf8" })
    assert.equal(JSON.parse(owner.stdout).result.ok, true)
    assert.equal(fs.existsSync(lockFile), false)

    fs.writeFileSync(lockFile, JSON.stringify({
      pid: process.pid,
      processIdentity: "foreign-owner",
      ownerToken: "foreign",
      projectName: "another-process",
      operation: "foreign operation"
    }))
    const foreignRelease = `
      import { MoriartyDebugLock } from "file://${lockModule}"
      const lock = new MoriartyDebugLock({ repositoryRoot: process.argv[1], operation: "other", lockPath: process.argv[2] })
      lock.held = true
      lock.ownerToken = "different-owner"
      lock.release()
    `
    spawnSync(process.execPath, ["--input-type=module", "-e", foreignRelease, root, lockFile])
    assert.equal(fs.existsSync(lockFile), true)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("shared debug lock recovers after abnormal child termination", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-pid-abnormal-"))
  const lockFile = path.join(root, "moriarty_debug.pid")
  const lockModule = path.join(repositoryRoot, "scripts/moriarty-debug-lock.mjs")
  try 
{
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { MoriartyDebugLock } from "file://${lockModule}"
      const lock = new MoriartyDebugLock({ repositoryRoot: process.argv[1], operation: "abnormal operation", lockPath: process.argv[2] })
      const result = lock.acquire()
      process.stdout.write(result.ok ? "ready\\n" : "blocked\\n")
      setInterval(() => {}, 1000)
    `, root, lockFile], { stdio: ["ignore", "pipe", "pipe"] })
    await new Promise<void>((resolve, reject) => 
{
      child.stdout.once("data", (chunk) => 
{
        if (chunk.toString().includes("ready")) resolve()
        else reject(new Error(chunk.toString()))
      })
      child.once("error", reject)
    })
    child.kill("SIGKILL")
    await new Promise<void>((resolve) => child.once("close", () => resolve()))

    const probe = `
      import { MoriartyDebugLock } from "file://${lockModule}"
      const lock = new MoriartyDebugLock({ repositoryRoot: process.argv[1], operation: "recovery operation", lockPath: process.argv[2] })
      process.stdout.write(JSON.stringify(lock.acquire()))
    `
    const recovered = spawnSync(process.execPath, ["--input-type=module", "-e", probe, root, lockFile], { encoding: "utf8" })
    assert.equal(JSON.parse(recovered.stdout).ok, true)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("test harness rejects overlapping scratch and report roots", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-overlap-"))
  try 
{
    const result = spawnSync(process.execPath, [harness, "--mode=standalone", `--scratch-root=${root}`, `--report-root=${root}`], {
      cwd: repositoryRoot,
      encoding: "utf8"
    })
    assert.strictEqual(result.status, 2)
    assert.match(result.stderr, /Scratch root .* and report root .* overlap/)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("test harness status returns latest and specific absolute run paths without starting tests", () => 
{
  const env = { ...process.env }
  delete env.MORIARTY_TEST_SCRATCH_ROOT
  delete env.MORIARTY_TEST_REPORT_ROOT
  delete env.MORIARTY_TEST_RUN_ID
  const latest = spawnSync(process.execPath, [harness, "--status"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env
  })
  assert.strictEqual(latest.status, 0, latest.stderr)
  const status = JSON.parse(latest.stdout)
  assert.ok(status.runId)
  assert.ok(status.statusDetail)
  assert.equal(path.isAbsolute(status.reportDirectory), true)
  assert.equal(path.isAbsolute(status.manifestPath), true)
  assert.equal(status.manifestPath.endsWith("run.json"), true)
  assert.ok(Array.isArray(status.failedTests))

  const specific = spawnSync(process.execPath, [harness, "--status", `--status=${status.runId}`], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env
  })
  assert.strictEqual(specific.status, 0, specific.stderr)
  assert.equal(JSON.parse(specific.stdout).runId, status.runId)
})




test("test artifact freshness detects changed TypeScript and orphan compiled tests", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-test-artifacts-"))
  try 
{
    const sourceDir = path.join(root, "src/test/standalone")
    const outputDir = path.join(root, "out-test/test/standalone")
    fs.mkdirSync(sourceDir, { recursive: true })
    fs.mkdirSync(outputDir, { recursive: true })

    const source = path.join(sourceDir, "fresh.standalone.ts")
    const artifact = path.join(outputDir, "fresh.standalone.js")
    fs.writeFileSync(source, "test(\"one\", () => {})\n")
    fs.writeFileSync(artifact, "// old\n")

    const old = new Date(Date.now() - 10_000)
    const current = new Date()
    fs.utimesSync(artifact, old, old)
    fs.utimesSync(source, current, current)

    const helper = path.join(repositoryRoot, "scripts/test-artifacts.mjs")
    const probe = `
      import fs from "node:fs"
      import { findOrphanTestArtifacts, findStaleCompiledArtifacts } from "file://${helper}"
      process.stdout.write(JSON.stringify({
        stale: findStaleCompiledArtifacts(process.argv[1]),
        orphans: findOrphanTestArtifacts(process.argv[1])
      }))
    `
    let result = spawnSync(process.execPath, ["--input-type=module", "-e", probe, root], { cwd: repositoryRoot, encoding: "utf8" })
    assert.strictEqual(result.status, 0, result.stderr)
    const before = JSON.parse(result.stdout)
    assert.ok(before.stale.some((entry: { source: string }) => entry.source === "src/test/standalone/fresh.standalone.ts"))

    fs.utimesSync(artifact, current, current)
    fs.utimesSync(source, old, old)
    result = spawnSync(process.execPath, ["--input-type=module", "-e", probe, root], { cwd: repositoryRoot, encoding: "utf8" })
    assert.strictEqual(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).stale.length, 0)

    const orphan = path.join(outputDir, "orphan.standalone.js")
    fs.writeFileSync(orphan, "// no source\n")
    result = spawnSync(process.execPath, ["--input-type=module", "-e", probe, root], { cwd: repositoryRoot, encoding: "utf8" })
    assert.strictEqual(result.status, 0, result.stderr)
    assert.deepEqual(
      JSON.parse(result.stdout).orphans,
      ["out-test/test/standalone/orphan.standalone.js"]
    )
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})
