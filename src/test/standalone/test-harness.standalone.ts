import assert from "assert"
import { spawnSync } from "child_process"
import fs from "fs"
import { test } from "node:test"
import os from "os"
import path from "path"

const repositoryRoot = path.resolve(__dirname, "../../..")
const harness = path.join(repositoryRoot, "scripts/test-harness.mjs")

test("test harness lists standalone and VS Code inventories", () => {
  const result = spawnSync(process.execPath, [harness, "--list"], {
    cwd: repositoryRoot,
    encoding: "utf8"
  })
  assert.strictEqual(result.status, 0, result.stderr)
  const inventory = JSON.parse(result.stdout)
  assert.ok(inventory.standalone.files >= 1)
  assert.ok(inventory.integration.files >= 1)
})

test("VS Code runner rejects missing and invalid provider fixtures", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "twinny-harness-provider-"))
  const runner = path.join(repositoryRoot, "out/test/runTest.js")
  try {
    const missing = spawnSync(process.execPath, [runner], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        TWINNY_TEST_LOCKED: "1",
        TWINNY_TEST_SCRATCH_ROOT: root,
        TWINNY_TEST_REPORT_ROOT: root,
        TWINNY_DEV_PROVIDERS_FILE: path.join(root, "missing.json")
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
        TWINNY_TEST_LOCKED: "1",
        TWINNY_TEST_SCRATCH_ROOT: root,
        TWINNY_TEST_REPORT_ROOT: root,
        TWINNY_DEV_PROVIDERS_FILE: invalid
      }
    })
    assert.strictEqual(bad.status, 1)
    assert.match(`${bad.stdout}\n${bad.stderr}`, /Invalid development provider fixture/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("test artifact freshness detects changed TypeScript and orphan compiled tests", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "twinny-test-artifacts-"))
  try {
    const sourceDir = path.join(root, "src/test/standalone")
    const outputDir = path.join(root, "out/test/standalone")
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
      ["out/test/standalone/orphan.standalone.js"]
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
