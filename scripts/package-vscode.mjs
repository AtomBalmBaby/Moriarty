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
console.log(`Verified ${out} contains no Copilot SDK native runtime dependencies.`)
