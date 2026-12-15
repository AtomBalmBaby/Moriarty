/**
 * Temporary acceptance probe: native workspace grep measured through the production
 * tool interface against ordinary grep as an independent reference.
 * Not part of the shipped product; deleted when the assignment is reported.
 */
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { workspaceTools } from "../out/extension/tools/workspace.js"

const root = process.cwd()
const tools = workspaceTools(root)

const search = async (label, args, context, full = false) =>
{
  const started = Date.now()
  const result = await tools.run({ name: "grep", args }, context)
  console.log(`[${label}] ${Date.now() - started}ms failed=${result.failed ?? false} severity=${result.severity ?? "none"}`)
  const shown = full ? String(result.output) : String(result.output).split("\n").slice(0, 6).join("\n")
  console.log(shown)
  console.log(`  summary: ${result.summary}`)
  return result
}

/** Matching lines an ordinary grep finds, one per line, so the count is comparable. */
const grepLines = (args) =>
{
  try
  {
    return execFileSync("grep", ["-rEn", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter((line) => line.length).length
  }
  catch (error)
  {
    const status = error.status
    // grep exits 1 when nothing matched, which is a real zero.
    return status === 1 ? 0 : `unavailable: ${error.message.split("\n")[0]}`
  }
}

const fromSummary = (result) =>
{
  const match = /(\d+) match(?:es)? in (\d+) file/.exec(result.summary ?? "")
  return match ? `${match[1]} matching lines in ${match[2]} files` : (result.summary ?? "")
}

const file = path.join(root, "src/extension/tools/line-edit.ts")
const needle = "normalizeEditLinesArguments"

const single = await search("single file, known match", { pattern: needle, path: "src/extension/tools/line-edit.ts" })
console.log(`  reference grep -En on that file: ${grepLines([needle, file])} matching lines`)

await search("single file, no match", { pattern: "zzz-definitely-absent", path: "src/extension/tools/line-edit.ts" })

const absolute = await search("single file, absolute path", { pattern: needle, path: file })
console.log(`  identical to the relative search: ${absolute.output === single.output && absolute.summary === single.summary}`)

const directory = await search("directory", { pattern: "WorkspaceView", path: "src/extension/tools" })
console.log(`  reference grep -rEn over that directory: ${grepLines(["WorkspaceView", path.join(root, "src/extension/tools")])} matching lines; native reports ${fromSummary(directory)}`)

const workspace = await search("workspace", { pattern: "SEARCH_BUDGET_MS" }, undefined, true)
console.log(`  reference grep -rEn over src: ${grepLines(["SEARCH_BUDGET_MS", path.join(root, "src")])} matching lines; native reports ${fromSummary(workspace)}`)

await search("invalid expression", { pattern: "a]b(" })
await search("unbounded expression", { pattern: "(a+)+$" })

const controller = new AbortController()
controller.abort()
await search("cancelled", { pattern: needle, path: "src/extension/tools/line-edit.ts" }, { signal: controller.signal })
await search("after cancellation", { pattern: needle, path: "src/extension/tools/line-edit.ts" })

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "grep-probe-"))
fs.writeFileSync(path.join(scratch, "huge.txt"), `${"x".repeat(600 * 1024)}needle\n`)
const oversized = workspaceTools(scratch)
const oversizedStarted = Date.now()
const oversizedResult = await oversized.run({ name: "grep", args: { pattern: "needle", path: "huge.txt" } })
console.log(`[oversized named file] ${Date.now() - oversizedStarted}ms failed=${oversizedResult.failed ?? false}`)
console.log(String(oversizedResult.output))
fs.rmSync(scratch, { recursive: true, force: true })