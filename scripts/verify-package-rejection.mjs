/**
 * Demonstrates that package verification rejects substituted production artifacts.
 *
 * The failure this guards against: compiler-generated files replacing the bundled
 * entry point, which presence-only verification accepted and shipped. A copy of the
 * packaged extension is given a compiler-sized stand-in for its entry point, and the
 * verification must refuse it. The original package is only read.
 */
import assert from "node:assert"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const source = process.argv[2] ?? path.join(repositoryRoot, "moriarty-0.1.1-full.vsix")
assert.ok(fs.existsSync(source), `no packaged extension to probe at ${source}`)

const probe = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-rejection-"))
try {
  const target = path.join(probe, "corrupt.vsix")
  fs.copyFileSync(source, target)

  // A compiler-generated stand-in for the bundled entry point.
  const stubDirectory = path.join(probe, "extension", "out")
  fs.mkdirSync(stubDirectory, { recursive: true })
  const stub = Buffer.from(
    `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.value = 1;\n`
  )
  fs.writeFileSync(path.join(stubDirectory, "index.js"), stub)

  const replaced = spawnSync("zip", [target, "extension/out/index.js"], { cwd: probe, encoding: "utf8" })
  assert.strictEqual(replaced.status, 0, `could not substitute the entry point: ${replaced.stderr}`)

  const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "out", "build-manifest.json"), "utf8"))
  const recorded = manifest.artifacts.find((entry) => entry.path === "extension/out/index.js")
  assert.ok(recorded, "the build manifest does not record the extension entry point")

  const verify = spawnSync(
    process.execPath,
    [path.join(repositoryRoot, "scripts", "package-vscode.mjs"), `--verify=${target}`, "--variant=full"],
    { cwd: repositoryRoot, encoding: "utf8" }
  )

  const reported = `${verify.stdout}\n${verify.stderr}`
    .split("\n")
    .filter((line) => line.includes("extension/out/index.js") || line.includes("Compiler-generated"))
    .join("\n")

  const measurements = {
    recordedProductionEntryBytes: recorded.bytes,
    substitutedStubBytes: stub.byteLength,
    verifyExitCode: verify.status,
    rejected: verify.status !== 0
  }
  console.log(JSON.stringify(measurements, null, 2))
  if (reported) console.log(reported)

  assert.ok(verify.status !== 0, "package verification must reject a substituted entry point")
  assert.match(reported, /Compiler-generated artifacts replaced production bundles/)
  assert.ok(
    recorded.bytes > stub.byteLength * 100,
    "the recorded entry point must be far larger than the compiler stand-in"
  )
} finally {
  fs.rmSync(probe, { recursive: true, force: true })
}