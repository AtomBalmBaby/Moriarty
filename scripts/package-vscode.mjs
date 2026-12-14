import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const args = process.argv.slice(2)
const flag = (name) => {
  const equal = args.find((arg) => arg.startsWith(`${name}=`))
  if (equal) return equal.slice(name.length + 1)
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

const target = flag("--target")
execFileSync("npm", ["run", "clean"], { stdio: "inherit" })
execFileSync("npm", ["run", "build"], { stdio: "inherit" })
execFileSync(
  "npm",
  ["exec", "--", "vsce", "package", "--allow-missing-repository", ...args],
  { stdio: "inherit" }
)

const rootPackage = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const base = `${rootPackage.name}-${rootPackage.version}`
const out = flag("--out") || (target ? `${base}-${target}.vsix` : `${base}.vsix`)
const listing = execFileSync("unzip", ["-l", out], { encoding: "utf8" })
const required = [
  "extension/out/index.js",
  "extension/package.json"
]
const missing = required.filter((entry) => !listing.includes(entry))
if (missing.length) {
  throw new Error(`VSIX ${out} is missing required extension entries:\n${missing.join("\n")}`)
}
const forbidden = [
  "@microsoft/copilot-sdk-linux",
  "@microsoft/copilot-sdk-darwin",
  "@microsoft/copilot-sdk-win32",
  "@koromix/koffi"
]
const leaked = forbidden.filter((entry) => listing.includes(entry))
if (leaked.length) {
  throw new Error(`VSIX ${out} contains prohibited Copilot native dependency entries:\n${leaked.join("\n")}`)
}

const forbiddenData = [
  { pattern: /^extension\/\.(twinny|moriarty)\//, label: "local project data directory" },
  { pattern: /\.(sqlite3?|vscdb)$/i, label: "database file" },
  { pattern: /\/\.env$/i, label: "environment credential file" },
  { pattern: /(id_rsa|id_ed25519|\.pem)$/i, label: "private key material" },
  { pattern: /^extension\/((src|scripts|\.vscode|\.github|docs|deploy|packages|target)\/|(test-results|benchmark-results|out\/test)\/)/, label: "source, tooling or test artifact directory" },
  { pattern: /\.(vsix|log|tap)$/i, label: "build or test output artifact" },
  { pattern: /\.fixture(\.[^/]+)?$/i, label: "test fixture" },
  { pattern: /^extension\/(moriarty-agent-bench-recording|moriarty\.gateway)\.json$/, label: "development recording or gateway configuration" },
  { pattern: /^extension\/(bug-report|COPILOT_HAIKU_TASK|INTENT|CUSTOM_AGENT_PROFILES|Copilot_Twinny_Custom_Agents_Prompt|MCP_STREAMABLE_HTTP|MORIARTY_TODO_FEEDBACK_ARCHITECTURE_NATIVE_SQLITE|MORIARTY_EVIDENCE_MANIFESTO|Moriarty_Custom_Agents_Spec)\.md$/, label: "development notes" }
  { pattern: /^extension\/out\/(gateway|licensing)\//, label: "compiled output of a removed component" }
]
const entryPattern = /^\s*\d+\s+\S+\s+\S+\s+(.*)$/
const paths = listing.split("\n").map((line) => line.match(entryPattern)?.[1]).filter(Boolean)
const dataLeaks = []
for (const { pattern, label } of forbiddenData) {
  for (const entry of paths) {
    if (pattern.test(entry)) dataLeaks.push(`${label}: ${entry}`)
  }
}
if (dataLeaks.length) {
  throw new Error(`VSIX ${out} contains local project data, databases, credentials or development artifacts:\n${dataLeaks.join("\n")}`)
}
console.log(`Verified ${out} contains no Copilot SDK native runtime dependencies and no local project data, databases, credentials or development artifacts.`)
