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

const sdkVersion = JSON.parse(
  fs.readFileSync(path.resolve("package.json"), "utf8")
).dependencies["@microsoft/copilot-sdk"]
  .replace(/^[^\d]*/, "")

const target = flag("--target")
const targetToSdk = (value) => {
  if (value === "linux-x64") {
    const sdkPlatform = process.env.COPILOT_SDK_LIBC === "musl" ? "linuxmusl-x64" : "linux-x64"
    return [sdkPlatform, "@koromix/koffi-linux-x64"]
  }
  if (value === "linux-arm64") {
    const sdkPlatform = process.env.COPILOT_SDK_LIBC === "musl" ? "linuxmusl-arm64" : "linux-arm64"
    return [sdkPlatform, "@koromix/koffi-linux-arm64"]
  }
  if (value === "darwin-x64") return ["darwin-x64", "@koromix/koffi-darwin-x64"]
  if (value === "darwin-arm64") return ["darwin-arm64", "@koromix/koffi-darwin-arm64"]
  if (value === "win32-x64") return ["win32-x64", "@koromix/koffi-win32-x64"]
  if (value === "win32-arm64") return ["win32-arm64", "@koromix/koffi-win32-arm64"]
  return undefined
}

const currentSdk = (() => {
  if (process.platform === "linux") {
    return process.arch === "arm64"
      ? ["linux-arm64", "@koromix/koffi-linux-arm64"]
      : ["linux-x64", "@koromix/koffi-linux-x64"]
  }
  if (process.platform === "darwin") {
    return process.arch === "arm64"
      ? ["darwin-arm64", "@koromix/koffi-darwin-arm64"]
      : ["darwin-x64", "@koromix/koffi-darwin-x64"]
  }
  if (process.platform === "win32") {
    return process.arch === "arm64"
      ? ["win32-arm64", "@koromix/koffi-win32-arm64"]
      : ["win32-x64", "@koromix/koffi-win32-x64"]
  }
  return undefined
})()

const resolved = target ? targetToSdk(target) : currentSdk
if (!resolved) {
  throw new Error(`Unsupported VSIX target: ${target || `${process.platform}-${process.arch}`}`)
}

const [sdkPlatform, koffiPlatform] = resolved
const sdkPackage = `@microsoft/copilot-sdk-${sdkPlatform}`
const koffiPackage = koffiPlatform

execFileSync(
  "npm",
  [
    "install",
    "--no-save",
    "--ignore-scripts",
    `${sdkPackage}@${sdkVersion}`,
    `${koffiPackage}@3.3.8`
  ],
  { stdio: "inherit" }
)

execFileSync("npm", ["run", "build"], { stdio: "inherit" })
execFileSync(
  "npm",
  ["exec", "--", "vsce", "package", "--allow-missing-repository", ...args],
  { stdio: "inherit" }
)

const out = flag("--out") ||
  (target ? `moriarty-copilot-${target}.vsix` : `moriarty-copilot-${sdkPlatform}.vsix`)
const listing = execFileSync("unzip", ["-l", out], { encoding: "utf8" })
const wrapperName = sdkPlatform.startsWith("win32")
  ? "copilot-runtime.exe"
  : "copilot-runtime"
const required = [
  `extension/node_modules/@microsoft/copilot-sdk/package.json`,
  `extension/node_modules/@microsoft/copilot-sdk-${sdkPlatform}/package.json`,
  `extension/node_modules/@microsoft/copilot-sdk-${sdkPlatform}/prebuilds/${sdkPlatform}/${wrapperName}`,
  `extension/node_modules/@microsoft/copilot-sdk-${sdkPlatform}/prebuilds/${sdkPlatform}/runtime.node`,
  `extension/node_modules/${koffiPackage}/package.json`,
  `extension/node_modules/koffi/package.json`
]
const missing = required.filter((entry) => !listing.includes(entry))
if (missing.length) {
  throw new Error(`VSIX ${out} is missing SDK packaging entries:\n${missing.join("\n")}`)
}
console.log(`Verified Copilot SDK native dependencies in ${out} for ${sdkPlatform}.`)
