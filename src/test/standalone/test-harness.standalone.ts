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
