/**
 * Native workspace grep reliability, checked through the same entry the chat loop
 * uses: `workspaceTools(...).run`. What the tool must report when it searched,
 * what it could not search and why, and what it refused before searching.
 */
import * as assert from "node:assert"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { type WalkBounds, WorkspaceView } from "../../extension/tools/view"
import { type ToolExtras, workspaceTools } from "../../extension/tools/workspace"

const write = (root: string, file: string, content: string) =>
{
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), content)
}

const fixture = () =>
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grep-reliability-"))
  write(root, "src/alpha.ts", "export const alpha = 1\nconst needleHere = \"found\"\n")
  write(root, "src/beta.ts", "export const beta = 2\n")
  write(root, "docs/notes.md", "notes mention alpha\n")
  return root
}

/**
 * A view that counts the walks a tool asks for, so an explicit file search can be
 * shown not to enumerate the wider workspace. It records only what it delegates.
 */
class CountingView extends WorkspaceView
{
  workspaceWalks = 0
  scopedWalks = 0

  public override async filesWithin(bounds: WalkBounds = {})
  {
    this.workspaceWalks++
    return super.filesWithin(bounds)
  }

  public override async filesUnderWithin(target: string, bounds: WalkBounds = {})
  {
    this.scopedWalks++
    return super.filesUnderWithin(target, bounds)
  }
}

/** The tool result of one `grep` call, with the milliseconds it took. */
const search = async (tools: ReturnType<typeof workspaceTools>, args: Record<string, string>, context?: { signal?: AbortSignal }) =>
{
  const started = Date.now()
  const result = await tools.run({ name: "grep", args }, context)
  return { result, ms: Date.now() - started }
}

test("a single named file is searched directly and its matches reported", async () =>
{
  const root = fixture()
  const tools = workspaceTools(root)
  const relative = await search(tools, { pattern: "needleHere", path: "src/alpha.ts" })
  assert.ok(!relative.result.failed, "a successful search is not a failed one")
  assert.match(relative.result.output, /^src\/alpha\.ts\n/)
  assert.match(relative.result.output, /needleHere/)
  assert.match(relative.result.summary, /1 match in 1 file/)

  const absolute = await search(tools, { pattern: "needleHere", path: path.join(root, "src/alpha.ts") })
  assert.ok(!absolute.result.failed, "an absolute-path search is not a failed one")
  assert.strictEqual(absolute.result.output, relative.result.output, "an absolute path and its workspace-relative path search the same file the same way")
  assert.strictEqual(absolute.result.summary, relative.result.summary)

  const dotted = await search(tools, { pattern: "needleHere", path: "./src/alpha.ts" })
  assert.strictEqual(dotted.result.output, relative.result.output)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a single named file with no match reports a complete search, not an unfinished one", async () =>
{
  const root = fixture()
  const tools = workspaceTools(root)
  const { result } = await search(tools, { pattern: "zzz-absent", path: "src/alpha.ts" })
  assert.ok(!result.failed, "a search that completed without matches is not a failed one")
  assert.strictEqual(result.output, "No matches.")
  assert.strictEqual(result.severity, undefined)
  assert.match(result.summary, /no matches$/)
  assert.doesNotMatch(result.output, /stopped early|narrow the path/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("an explicit file search never enumerates the wider workspace", async () =>
{
  const root = fixture()
  // A sibling that holds the same match: reporting it would mean the walk reached it.
  write(root, "src/gamma.ts", "const needleHere = \"elsewhere\"\n")
  const view = new CountingView(root)
  const tools = workspaceTools(view)
  const { result } = await search(tools, { pattern: "needleHere", path: "src/alpha.ts" })
  assert.strictEqual(view.workspaceWalks, 0, "a named file must not walk the workspace tree")
  assert.strictEqual(view.scopedWalks, 1, "a named file is walked as its own single entry")
  assert.doesNotMatch(result.output, /gamma\.ts/)
  assert.match(result.summary, /in 1 file/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("directory and workspace searches agree with an ordinary grep", async () =>
{
  const root = fixture()
  const tools = workspaceTools(root)
  const directory = await search(tools, { pattern: "needleHere", path: "src" })
  const reference = execFileSync("grep", ["-rn", "needleHere", path.join(root, "src")], { encoding: "utf8" }).trim().split("\n")
  assert.ok(!directory.result.failed, "a directory search is not a failed one")
  assert.strictEqual(
    reference.length,
    1,
    `ordinary grep found ${reference.length} matching line(s) in src; the native search must find the same`
  )
  assert.match(directory.result.output, /src\/alpha\.ts/)

  const workspace = await search(tools, { pattern: "alpha" })
  assert.ok(!workspace.result.failed, "a workspace search is not a failed one")
  assert.match(workspace.result.output, /src\/alpha\.ts/)
  assert.match(workspace.result.output, /docs\/notes\.md/)
  assert.match(workspace.result.summary, /2 matches in 2 files/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a regex and a literal both behave predictably, and the literal reading is named", async () =>
{
  const root = fixture()
  write(root, "notes/keys.json", "{\"ctrl+i\": \"bound\"}\n")
  const tools = workspaceTools(root)

  const regex = await search(tools, { pattern: "needle\\w*" })
  assert.ok(!regex.result.failed, "a regular-expression search is not a failed one")
  assert.match(regex.result.summary, /1 match/)

  const literal = await search(tools, { pattern: "ctrl+i" })
  assert.ok(!literal.result.failed, "a literal-reading search is not a failed one")
  assert.match(literal.result.output, /^\(Nothing matched as a regular expression; these match the text as written\.\)/)
  assert.match(literal.result.output, /ctrl\+i/)

  const escaped = await search(tools, { pattern: "ctrl\\+i" })
  assert.ok(!escaped.result.failed, "an escaped-pattern search is not a failed one")
  assert.match(escaped.result.output, /ctrl\+i/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("an expression that does not compile is refused with what to send instead", async () =>
{
  const root = fixture()
  const tools = workspaceTools(root)
  const { result } = await search(tools, { pattern: "a]b(", path: "src" })
  assert.strictEqual(result.failed, true)
  assert.match(result.output, /not a valid regular expression/)
  assert.doesNotMatch(result.output, /No matches\./)
  assert.match(result.summary, /^grep failed/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("an expression with no bound is refused instead of allowed to hang", async () =>
{
  const root = fixture()
  write(root, "src/long.ts", `${"a".repeat(30)}b\n`)
  const tools = workspaceTools(root)
  for (const pattern of ["(a+)+$", "(a|aa)+$"]) 
  {
    const { result, ms } = await search(tools, { pattern, path: "src/long.ts" })
    assert.strictEqual(result.failed, true, `${pattern} must be refused, not searched`)
    assert.match(result.output, /no bound a search can enforce/)
    assert.ok(ms < 2000, `${pattern} returned in ${ms} ms instead of hanging`)
  }
  fs.rmSync(root, { recursive: true, force: true })
})

test("a file that could not be read is reported, never answered with no matches", async () =>
{
  const root = fixture()
  write(root, "huge.txt", `${"x".repeat(600 * 1024)}needle\n`)
  const tools = workspaceTools(root)
  const { result } = await search(tools, { pattern: "needle", path: "huge.txt" })
  assert.strictEqual(result.failed, true)
  assert.doesNotMatch(result.output, /No matches\./)
  assert.match(result.output, /searched nothing/)
  assert.match(result.output, /huge\.txt: it is larger than the 512 KB read bound/)
  assert.match(result.output, /No statement about the searched content can be drawn/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a cancelled search is reported as cancelled, and the next search still runs", async () =>
{
  const root = fixture()
  const tools = workspaceTools(root)
  const controller = new AbortController()
  controller.abort()
  const cancelled = await search(tools, { pattern: "needleHere", path: "src/alpha.ts" }, { signal: controller.signal })
  assert.strictEqual(cancelled.result.failed, true)
  assert.doesNotMatch(cancelled.result.output, /No matches\./)
  assert.doesNotMatch(cancelled.result.output, /narrow the path/)
  assert.match(cancelled.result.output, /cancelled before it searched anything/)

  const after = await search(tools, { pattern: "needleHere", path: "src/alpha.ts" })
  assert.ok(!after.result.failed, "the search after a cancellation runs")
  assert.match(after.result.summary, /1 match in 1 file/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a search does not wait on any workspace indexing operation", async () =>
{
  const root = fixture()
  const extras: ToolExtras = {
    workspaceSearch: {
      search: () => new Promise(() => undefined),
      coverage: () => new Promise(() => undefined)
    }
  }
  const tools = workspaceTools(root, [], extras)
  const { result, ms } = await search(tools, { pattern: "needleHere", path: "src/alpha.ts" })
  assert.ok(!result.failed, "a search beside an unresolved index is not a failed one")
  assert.match(result.summary, /1 match in 1 file/)
  assert.ok(ms < 5000, `the search answered in ${ms} ms while the index never resolved`)
  fs.rmSync(root, { recursive: true, force: true })
})

test("enumeration bounds stop and say which bound stopped them", async () =>
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grep-walk-"))
  for (let index = 0; index < 40; index++) write(root, `src/f${String(index).padStart(2, "0")}.ts`, `export const f${index} = ${index}\n`)
  const view = new WorkspaceView(root)

  const limited = await view.filesWithin({ limit: 5 })
  assert.strictEqual(limited.files.length, 5)
  assert.strictEqual(limited.stopped, "limit")

  const overBudget = await view.filesWithin({ budgetMs: 0 })
  assert.strictEqual(overBudget.stopped, "budget")

  const cancelled = new AbortController()
  cancelled.abort()
  const aborted = await view.filesUnderWithin(path.join(root, "src"), { signal: cancelled.signal })
  assert.strictEqual(aborted.files.length, 0)
  assert.strictEqual(aborted.stopped, "cancelled")

  const uncapped = await view.filesWithin()
  assert.strictEqual(uncapped.files.length, 40)
  assert.strictEqual(uncapped.stopped, undefined)
  fs.rmSync(root, { recursive: true, force: true })
})

test("native grep is fast where an explicit file is named", async () =>
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grep-speed-"))
  for (let index = 0; index < 200; index++) write(root, `src/mod${index}.ts`, `export const mod${index} = ${index}\nconst needleHere = ${index}\n`)
  const tools = workspaceTools(root)

  const single = await search(tools, { pattern: "needleHere", path: "src/mod7.ts" })
  assert.match(single.result.summary, /1 match in 1 file/)
  assert.ok(single.ms < 500, `a single-file search took ${single.ms} ms`)

  const workspace = await search(tools, { pattern: "needleHere" })
  assert.match(workspace.result.summary, /200 matches in 200 files/)
  assert.ok(workspace.ms < 8000, `a workspace search took ${workspace.ms} ms`)

  console.log(`measured: single-file grep ${single.ms} ms; workspace grep of 200 files ${workspace.ms} ms`)
  fs.rmSync(root, { recursive: true, force: true })
})