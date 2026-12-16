/**
 * Packages the two official Moriarty distribution variants from one source tree.
 *
 * `moriarty-<version>.vsix`      Marketplace-compatible: no proposed API is enabled,
 *                                so it satisfies Marketplace publication validation
 *                                without any bypass flag.
 * `moriarty-<version>-full.vsix` Complete: declares VS Code's `browser` proposed API
 *                                for the native integrated browser. Never published to
 *                                the Marketplace; distributed through GitHub Releases.
 *
 * The two variants carry the same extension identity (`name`, `publisher`) and the same
 * version. The only manifest difference is `enabledApiProposals`; runtime capability
 * detection decides whether the browser tool is offered, so the Marketplace variant
 * simply runs without it and never advertises browser capabilities to the model.
 *
 * The Marketplace manifest is rendered in place for the duration of its packaging step
 * and restored byte-for-byte afterwards, verified against the original bytes.
 */
import { execFileSync, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const args = process.argv.slice(2)

const flag = (name) => {
  const equal = args.find((arg) => arg.startsWith(`${name}=`))
  if (equal) return equal.slice(name.length + 1)
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

const target = flag("--target")
const variant = flag("--variant") ?? "both"
const knownVariants = ["full", "marketplace", "both"]
if (!knownVariants.includes(variant)) {
  throw new Error(`--variant must be one of ${knownVariants.join(", ")}, got "${variant}"`)
}
const wants = (name) => variant === "both" || variant === name

const rootPackagePath = path.join(root, "package.json")
const rootPackage = JSON.parse(fs.readFileSync(rootPackagePath, "utf8"))
const base = `${rootPackage.name}-${rootPackage.version}`
const vsceBin = path.join(root, "node_modules", "@vscode", "vsce", "vsce")

/** `--verify=<file>` checks an existing archive against the recorded build without rebuilding. */
const verifyOnly = flag("--verify")

if (!verifyOnly) {
  execFileSync("npm", ["run", "hierarchy:gate"], { stdio: "inherit", cwd: root })
  execFileSync("npm", ["run", "clean:out"], { stdio: "inherit", cwd: root })
  execFileSync("npm", ["run", "build"], { stdio: "inherit", cwd: root })
}

/**
 * Production artifacts are recorded with content hashes by the build, so packaging
 * can prove the archive carries the bundles it was built from. Test compilation
 * writes `out-test` and never contributes to this manifest.
 */
const manifestPath = path.join(root, "out", "build-manifest.json")
if (!fs.existsSync(manifestPath)) {
  throw new Error("Production build did not record out/build-manifest.json; packaging cannot verify production artifacts.")
}
const buildManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
const recordedArtifacts = new Map((buildManifest.artifacts ?? []).map((entry) => [entry.path, entry]))
const requiredProductionArtifacts = [
  "extension/out/index.js",
  "extension/out/node/cli.js",
  "extension/out/sidebar.js",
  "extension/out/lab.js",
  "extension/out/canvas.js"
]
for (const required of requiredProductionArtifacts) {
  if (!recordedArtifacts.has(required)) {
    throw new Error(`out/build-manifest.json does not record required production artifact ${required}`)
  }
}

/**
 * The packaged manifest never re-enters the build: `vscode:prepublish` would run the
 * packaging script again. The build already ran above, so that hook is removed for both
 * variants and the remaining difference is only `enabledApiProposals`.
 */
const renderManifest = (forMarketplace) => {
  const manifest = structuredClone(rootPackage)
  delete manifest.scripts?.["vscode:prepublish"]
  if (forMarketplace) delete manifest.enabledApiProposals
  return manifest
}

const packageVariant = (forMarketplace, outFile) => {
  const originalBytes = fs.readFileSync(rootPackagePath)
  try {
    fs.writeFileSync(rootPackagePath, `${JSON.stringify(renderManifest(forMarketplace), null, 2)}\n`)
    execFileSync(
      process.execPath,
      [vsceBin, "package", "--allow-missing-repository", "--out", outFile],
      { stdio: "inherit", cwd: root }
    )
  } finally {
    fs.writeFileSync(rootPackagePath, originalBytes)
    if (!fs.readFileSync(rootPackagePath).equals(originalBytes)) {
      throw new Error(`FATAL: ${rootPackagePath} was not restored after packaging. Restore it before continuing.`)
    }
  }
}

const required = ["extension/out/index.js", "extension/package.json"]
const forbidden = [
  "@microsoft/copilot-sdk-linux",
  "@microsoft/copilot-sdk-darwin",
  "@microsoft/copilot-sdk-win32",
  "@koromix/koffi"
]
const forbiddenData = [
  { pattern: /^extension\/\.(twinny|moriarty)\//, label: "local project data directory" },
  { pattern: /^extension\/\.ls-output\.txt$/, label: "temporary shell output artifact" },
  { pattern: /\.(sqlite3?|vscdb)$/i, label: "database file" },
  { pattern: /\/\.env$/i, label: "environment credential file" },
  { pattern: /(id_rsa|id_ed25519|\.pem)$/i, label: "private key material" },
  { pattern: /^extension\/((src|scripts|\.vscode|\.github|docs|deploy|packages|target)\/|(test-results|benchmark-results|out\/test)\/)/, label: "source, tooling or test artifact directory" },
  { pattern: /\.(vsix|log|tap)$/i, label: "build or test output artifact" },
  { pattern: /\.fixture(\.[^/]+)?$/i, label: "test fixture" },
  { pattern: /^extension\/(moriarty-agent-bench-recording|moriarty\.gateway)\.json$/, label: "development recording or gateway configuration" },
  { pattern: /^extension\/(bug-report|COPILOT_HAIKU_TASK|INTENT|CUSTOM_AGENT_PROFILES|Copilot_Twinny_Custom_Agents_Prompt|MCP_STREAMABLE_HTTP|MORIARTY_TODO_FEEDBACK_ARCHITECTURE_NATIVE_SQLITE|MORIARTY_EVIDENCE_MANIFESTO|Moriarty_Custom_Agents_Spec)\.md$/, label: "development notes" },
  { pattern: /^extension\/out\/(gateway|licensing)\//, label: "compiled output of a removed component" },
  { pattern: /^extension\/.*\.sha256$/, label: "checksum sidecar" }
]
const entryPattern = /^\s*\d+\s+\S+\s+\S+\s+(.*)$/

const inspect = (file, forMarketplace) => {
  const listing = execFileSync("unzip", ["-l", file], { encoding: "utf8" })
  const paths = listing.split("\n").map((line) => line.match(entryPattern)?.[1]).filter(Boolean)

  const missing = required.filter((entry) => !listing.includes(entry))
  if (missing.length) throw new Error(`VSIX ${file} is missing required extension entries:\n${missing.join("\n")}`)
  // Presence proves nothing: a compiler-generated stub satisfies `required`.
  // The archived bytes must equal the bundles the production build recorded.
  // Extraction streams to disk, so multi-megabyte bundles and native objects are
  // never buffered whole.
  const replaced = []
  const extraction = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-vsix-verify-"))
  try {
    for (const artifact of buildManifest.artifacts ?? []) {
      if (!listing.includes(artifact.path)) continue
      const target = path.join(extraction, artifact.path.replace(/\//g, "_"))
      const descriptor = fs.openSync(target, "w")
      const result = spawnSync("unzip", ["-p", file, artifact.path], { stdio: ["ignore", descriptor, "ignore"] })
      fs.closeSync(descriptor)
      if (result.status !== 0) {
        replaced.push(`${artifact.path}: could not be read back from the archive (unzip exit ${result.status})`)
        continue
      }
      const bytes = fs.readFileSync(target)
      const digest = crypto.createHash("sha256").update(bytes).digest("hex")
      if (digest !== artifact.sha256 || bytes.byteLength !== artifact.bytes) {
        replaced.push(`${artifact.path}: archived ${bytes.byteLength} bytes (sha256 ${digest.slice(0, 12)}) but the production build recorded ${artifact.bytes} bytes (sha256 ${artifact.sha256.slice(0, 12)})`)
      }
      fs.rmSync(target, { force: true })
    }
  } finally {
    fs.rmSync(extraction, { recursive: true, force: true })
  }
  if (replaced.length) {
    throw new Error(`VSIX ${file} does not carry the production build recorded in out/build-manifest.json. Compiler-generated artifacts replaced production bundles:\n${replaced.join("\n")}`)
  }

  const leaked = forbidden.filter((entry) => listing.includes(entry))
  if (leaked.length) throw new Error(`VSIX ${file} contains prohibited Copilot native dependency entries:\n${leaked.join("\n")}`)

  const dataLeaks = []
  for (const { pattern, label } of forbiddenData) {
    for (const entry of paths) if (pattern.test(entry)) dataLeaks.push(`${label}: ${entry}`)
  }
  if (dataLeaks.length) {
    throw new Error(`VSIX ${file} contains local project data, databases, credentials or development artifacts:\n${dataLeaks.join("\n")}`)
  }

  // The distribution contract: identity, version and proposed-API surface.
  const packaged = JSON.parse(
    execFileSync("unzip", ["-p", file, "extension/package.json"], { encoding: "utf8" })
  )
  const problems = []
  if (packaged.name !== rootPackage.name) problems.push(`name is ${packaged.name}`)
  if (packaged.publisher !== rootPackage.publisher) problems.push(`publisher is ${packaged.publisher}`)
  if (packaged.version !== rootPackage.version) problems.push(`version is ${packaged.version}`)

  const proposals = packaged.enabledApiProposals
  if (forMarketplace) {
    if (Array.isArray(proposals) && proposals.length > 0) {
      problems.push(`Marketplace variant enables proposed API ${JSON.stringify(proposals)}`)
    }
  } else {
    const expected = rootPackage.enabledApiProposals ?? []
    if (JSON.stringify(proposals) !== JSON.stringify(expected)) {
      problems.push(`full variant enables ${JSON.stringify(proposals)}, expected ${JSON.stringify(expected)}`)
    }
  }
  if (problems.length) throw new Error(`VSIX ${file} violates the distribution contract:\n${problems.join("\n")}`)

  return { proposals: proposals ?? [] }
}

const checksum = (file) => {
  const digest = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
  const sidecar = `${file}.sha256`
  fs.writeFileSync(sidecar, `${digest}  ${path.basename(file)}\n`)
  return digest
}

/** Verifying an existing archive needs no build, gate or packaging step. */
if (verifyOnly) {
  const { proposals } = inspect(verifyOnly, variant !== "marketplace")
  console.log(`Verified ${verifyOnly} against out/build-manifest.json: identity ${rootPackage.publisher}.${rootPackage.name} ${rootPackage.version}, proposed API ${JSON.stringify(proposals)}`)
  process.exit(0)
}

const produced = []
if (wants("marketplace")) {
  const file = flag("--out") && variant === "marketplace" ? flag("--out") : `${base}.vsix`
  packageVariant(true, file)
  const { proposals } = inspect(file, true)
  produced.push({ file, kind: "marketplace", checksum: checksum(file), proposals })
}
if (wants("full")) {
  const file = flag("--out") && variant === "full" ? flag("--out") : `${base}-full.vsix`
  packageVariant(false, file)
  const { proposals } = inspect(file, false)
  produced.push({ file, kind: "full", checksum: checksum(file), proposals })
}

for (const item of produced) {
  console.log(`Verified ${path.basename(item.file)} (${item.kind}): identity ${rootPackage.publisher}.${rootPackage.name} ${rootPackage.version}, proposed API ${JSON.stringify(item.proposals)}, sha256 ${item.checksum}`)
}