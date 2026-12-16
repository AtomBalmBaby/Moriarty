/**
 * Demonstrates the build-artifact overwrite mechanism and its correction.
 *
 * Before: test compilation (`tsc -p . --outDir out`) and production bundling
 * shared one output directory, so compiling tests replaced the bundled extension
 * entry point with a compiler-generated file a fraction of its size. Packaging
 * checked only that the entry point existed, so the replacement shipped.
 *
 * After: test compilation writes `out-test`, which the production build never
 * reads, and packaging verifies archived bytes against the hashes the build
 * recorded rather than checking presence.
 *
 * The reproduction runs in an isolated temporary directory, so it never touches
 * the repository build.
 */
import assert from "node:assert"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const compiler = path.join(repositoryRoot, "node_modules", "typescript", "bin", "tsc")

/** Stands in for the bundled production entry point the build produced. */
const BUNDLE_BYTES = 22000000
const digest = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex")

const fixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-build-isolation-"))
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  fs.mkdirSync(path.join(root, "out"), { recursive: true })
  fs.writeFileSync(path.join(root, "src", "index.ts"), "export const value = 1\n")
  // The shared-output configuration that caused the failure.
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    `${JSON.stringify({
      compilerOptions: {
        rootDir: "src",
        outDir: "out",
        target: "ES2020",
        module: "commonjs",
        strict: true,
        // Isolated from any @types the surrounding directory happens to hold.
        types: [],
        skipLibCheck: true
      },
      exclude: ["out", "out-test"]
    }, null, 2)}\n`
  )
  // The separated configuration the repository now uses.
  fs.writeFileSync(
    path.join(root, "tsconfig.test.json"),
    `${JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: { outDir: "out-test" },
      exclude: ["out", "out-test"]
    }, null, 2)}\n`
  )
  const bundle = Buffer.alloc(BUNDLE_BYTES, 0x65)
  fs.writeFileSync(path.join(root, "out", "index.js"), bundle)
  return { root, bundle, bundleDigest: digest(bundle) }
}

const compile = (root, config) => {
  const result = spawnSync(compiler, ["-p", path.join(root, config)], { cwd: root, encoding: "utf8" })
  if (result.status !== 0) {
    throw new Error(`tsc -p ${config} exited ${result.status}: ${result.stdout}${result.stderr}`)
  }
}

const measurements = {}
const { root, bundle, bundleDigest } = fixture()
try {
  // Reproduce the original mechanism: compiling tests over the production bundle.
  compile(root, "tsconfig.json")
  const replaced = fs.readFileSync(path.join(root, "out", "index.js"))
  measurements.overwriteMechanism = {
    productionBundleBytes: bundle.byteLength,
    compilerArtifactBytes: replaced.byteLength,
    bundleReplaced: digest(replaced) !== bundleDigest,
    artifactIsCompilerOutput: replaced.toString("utf8").includes("exports.value")
  }
  assert.ok(measurements.overwriteMechanism.bundleReplaced, "expected the shared output directory to replace the bundle")
  assert.ok(
    measurements.overwriteMechanism.compilerArtifactBytes < bundle.byteLength / 100,
    "expected the compiler artifact to be a fraction of the bundle"
  )

  // The correction: compiling tests leaves the production bundle untouched.
  fs.writeFileSync(path.join(root, "out", "index.js"), bundle)
  compile(root, "tsconfig.test.json")
  const intact = fs.readFileSync(path.join(root, "out", "index.js"))
  const testArtifact = path.join(root, "out-test", "index.js")
  measurements.separatedCompile = {
    bundleIntact: digest(intact) === bundleDigest,
    bundleBytes: intact.byteLength,
    testTreeWritten: fs.existsSync(testArtifact),
    testTreeBytes: fs.existsSync(testArtifact) ? fs.statSync(testArtifact).size : 0
  }
  assert.ok(measurements.separatedCompile.bundleIntact, "separated test compilation must not alter the production bundle")
  assert.ok(measurements.separatedCompile.testTreeWritten, "separated test compilation must write the test tree")
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

// The repository wiring that makes the isolation real.
const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"))
const ignore = fs.readFileSync(path.join(repositoryRoot, ".vscodeignore"), "utf8")
const harness = fs.readFileSync(path.join(repositoryRoot, "scripts", "test-harness.mjs"), "utf8")
const packaging = fs.readFileSync(path.join(repositoryRoot, "scripts", "package-vscode.mjs"), "utf8")

measurements.repositoryWiring = {
  buildTests: manifest.scripts["build-tests"],
  testCompileSeparated: manifest.scripts["build-tests"].includes("tsconfig.test.json"),
  packagingCleansProductionOnly:
    packaging.includes("[\"run\", \"clean:out\"]") && !packaging.includes("[\"run\", \"clean\"]"),
  packagingVerifiesContentHashes:
    packaging.includes("buildManifest.artifacts") && packaging.includes("sha256"),
  packagingRejectsSubstitution: packaging.includes("Compiler-generated artifacts replaced production bundles"),
  testTreeIgnored: ignore.includes("out-test/**"),
  harnessUsesTestTree:
    harness.includes("out-test/test/standalone") && !harness.includes("\"out/test/standalone\""),
  integrationSuiteGlob: fs
    .readFileSync(path.join(repositoryRoot, ".vscode-test.js"), "utf8")
    .includes("out-test/test/suite")
}

assert.strictEqual(measurements.repositoryWiring.testCompileSeparated, true)
assert.strictEqual(measurements.repositoryWiring.packagingCleansProductionOnly, true)
assert.strictEqual(measurements.repositoryWiring.packagingVerifiesContentHashes, true)
assert.strictEqual(measurements.repositoryWiring.packagingRejectsSubstitution, true)
assert.strictEqual(measurements.repositoryWiring.testTreeIgnored, true)
assert.strictEqual(measurements.repositoryWiring.harnessUsesTestTree, true)
assert.strictEqual(measurements.repositoryWiring.integrationSuiteGlob, true)

console.log(JSON.stringify(measurements, null, 2))