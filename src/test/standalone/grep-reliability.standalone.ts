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
import { type GrepRow, type ToolExtras, type WorkspaceSearchProvider, workspaceTools } from "../../extension/tools/workspace"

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
  assert.strictEqual(view.scopedWalks, 0, "a named file is its own entry and is never walked")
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

test("an expression with no bound is stopped at its own bound instead of hanging", async () =>
{
  const root = fixture()
  write(root, "src/long.ts", `${"a".repeat(30)}b\n`)
  const tools = workspaceTools(root)
  // The first has no bound this host can enforce, so its work runs where the call
  // may stop it: the search reaches a truthful terminal state instead of hanging.
  const stopped = await search(tools, { pattern: "(a+)+$", path: "src/long.ts" })
  assert.strictEqual(stopped.result.failed, true, "(a+)+$ reached a terminal state instead of hanging")
  assert.doesNotMatch(stopped.result.output, /No matches\./)
  assert.match(stopped.result.output, /searched nothing/)
  assert.match(stopped.result.output, /ran past/)
  assert.ok(stopped.ms < 15000, `(a+)+$ answered in ${stopped.ms} ms instead of hanging`)

  // The second is bounded enough to finish inside the bound, so it answers truthfully
  // rather than being refused for its shape alone.
  const finished = await search(tools, { pattern: "(a|aa)+$", path: "src/long.ts" })
  assert.ok(finished.ms < 15000, `(a|aa)+$ answered in ${finished.ms} ms instead of hanging`)
  assert.doesNotMatch(finished.result.output, /narrow the path/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a file larger than the shared read bound is searched when a call names it", async () =>
{
  const root = fixture()
  // Above the shared 512 KB read bound, below the bounded-memory bound a named file gets.
  write(root, "huge.txt", `${"x".repeat(600 * 1024)}\nneedle\n`)
  const tools = workspaceTools(root)
  const { result } = await search(tools, { pattern: "needle", path: "huge.txt" })
  assert.ok(!result.failed, `the named large file is searched: ${result.output}`)
  assert.match(result.output, /needle/)
  assert.match(result.summary, /1 match in 1 file/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a file beyond an arbitrary 512 KB or 8 MB threshold is searched at its end", async () =>
{
  const root = fixture()
  write(root, "enormous.txt", `${"x".repeat(8 * 1024 * 1024 + 1024)}needle-at-end\n`)
  const tools = workspaceTools(root)
  const { result } = await search(tools, { pattern: "needle-at-end", path: "enormous.txt" })
  assert.ok(!result.failed, `the enormous named file is searched: ${result.output}`)
  assert.match(result.output, /needle-at-end/)
  assert.match(result.summary, /1 match in 1 file/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a match spanning the incremental read chunk boundary is found", async () =>
{
  const root = fixture()
  const prefix = "x".repeat(64 * 1024 - 4)
  write(root, "chunked.txt", `${prefix}acrossBOUNDARY\n`)
  const tools = workspaceTools(root)
  const { result } = await search(tools, { pattern: "acrossBOUNDARY", path: "chunked.txt" })
  assert.ok(!result.failed, `the chunk-boundary match is searched: ${result.output}`)
  assert.match(result.output, /acrossBOUNDARY/)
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

/** The rows every file of a fixture would hold, each provably current against the disk. */
const indexedRows = async (root: string) =>
{
  const rows = new Map<string, GrepRow>()
  for (const file of await new WorkspaceView(root).files())
  {
    const stat = fs.statSync(file)
    rows.set(file, { text: fs.readFileSync(file, "utf8"), size: stat.size, mtimeMs: stat.mtime.getTime() })
  }
  return rows
}
/** A provider that records what a search asked of the existing index. */
class RecordingIndex implements WorkspaceSearchProvider
{
  scopeRequests: string[] = []

  constructor(private readonly rows: Map<string, GrepRow>, private readonly complete: boolean)
  {
  }

  async search()
  {
    return { results: [], total: 0 }
  }

  async grepRows(scope: { kind: "workspace" | "directory"; absolute: string })
  {
    this.scopeRequests.push(scope.kind)
    return { complete: this.complete, rows: this.rows }
  }
}

test("a workspace search consumes the existing index for its candidates", async () =>
{
  const root = fixture()
  const view = new CountingView(root)
  const index = new RecordingIndex(await indexedRows(root), true)
  const tools = workspaceTools(view, [], { workspaceSearch: index })
  const { result } = await search(tools, { pattern: "needleHere" })
  assert.ok(!result.failed, result.output)
  assert.strictEqual(index.scopeRequests.length, 1, "the search asked the existing index for its scope")
  assert.strictEqual(view.workspaceWalks, 0, "the index supplied the candidates, so no bounded walk was asked for")
  assert.match(result.summary, /1 match in 1 file/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a directory search searches the text the existing index already holds", async () =>
{
  const root = fixture()
  const absolute = path.join(root, "src", "alpha.ts")
  // The row holds different text than the file on disk, at the size and time the
  // disk reports, so it is provably current and is the text the search uses.
  const indexedText = "const indexedOnlyNeedle = true".padEnd(Buffer.byteLength(fs.readFileSync(absolute, "utf8")))
  const rows = new Map<string, GrepRow>([[absolute, { text: indexedText, size: Buffer.byteLength(indexedText), mtimeMs: fs.statSync(absolute).mtime.getTime() }]])
  const index = new RecordingIndex(rows, false)
  const tools = workspaceTools(root, [], { workspaceSearch: index })
  const { result } = await search(tools, { pattern: "indexedOnlyNeedle", path: "src" })
  assert.ok(!result.failed, result.output)
  assert.strictEqual(index.scopeRequests.join(","), "directory", "a directory search asked the index for its scope")
  assert.match(result.output, /indexedOnlyNeedle/, "the indexed text was searched: " + result.output)
  fs.rmSync(root, { recursive: true, force: true })
})

test("an index row that is not current cannot hide a match", async () =>
{
  const root = fixture()
  const absolute = path.join(root, "src", "alpha.ts")
  // The row claims other content and other size and time, so it is not the file.
  const rows = new Map<string, GrepRow>([[absolute, { text: "stale\n", size: 1, mtimeMs: 0 }]])
  const tools = workspaceTools(root, [], { workspaceSearch: new RecordingIndex(rows, false) })
  const { result } = await search(tools, { pattern: "needleHere", path: "src" })
  assert.ok(!result.failed, result.output)
  assert.match(result.output, /needleHere/, "a stale row cannot hide a match: the file is read instead")
  fs.rmSync(root, { recursive: true, force: true })
})

test("an index that does not hold the whole scope falls back to the filesystem", async () =>
{
  const root = fixture()
  const view = new CountingView(root)
  const tools = workspaceTools(view, [], { workspaceSearch: new RecordingIndex(new Map(), false) })
  const { result } = await search(tools, { pattern: "needleHere" })
  assert.ok(!result.failed, result.output)
  assert.strictEqual(view.workspaceWalks, 1, "the filesystem answered because the index was incomplete")
  assert.match(result.summary, /1 match in 1 file/)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a named file is searched without asking the index", async () =>
{
  const root = fixture()
  const index = new RecordingIndex(new Map(), true)
  const tools = workspaceTools(root, [], { workspaceSearch: index })
  await search(tools, { pattern: "needleHere", path: "src/alpha.ts" })
  assert.strictEqual(index.scopeRequests.length, 0, "an explicit file search consults no index")
  fs.rmSync(root, { recursive: true, force: true })
})

test("a directory search answers while the index never resolves", async () =>
{
  const root = fixture()
  const extras: ToolExtras = {
    workspaceSearch: {
      search: () => new Promise(() => undefined),
      coverage: () => new Promise(() => undefined),
      grepRows: () => new Promise(() => undefined)
    }
  }
  const tools = workspaceTools(root, [], extras)
  const { result, ms } = await search(tools, { pattern: "needleHere", path: "src" })
  assert.ok(!result.failed, "a directory search beside an unresolved index is not a failed one")
  assert.match(result.summary, /1 match in 1 file/)
  assert.ok(ms < 6000, `the search answered in ${ms} ms while the index never resolved`)
  fs.rmSync(root, { recursive: true, force: true })
})

test("an index-backed workspace search finds exactly what a direct one finds, and is measured against it", async () =>
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grep-index-speed-"))
  for (let index = 0; index < 400; index++) write(root, `src/mod${index}.ts`, `export const mod${index} = ${index}\nconst needleHere = ${index}\n`)
  const rows = await indexedRows(root)
  const direct = await search(workspaceTools(root), { pattern: "needleHere" })
  const accelerated = await search(workspaceTools(root, [], { workspaceSearch: new RecordingIndex(rows, true) }), { pattern: "needleHere" })
  // The index changes what is searched from, never what is found or how it is reported.
  assert.strictEqual(direct.result.summary, accelerated.result.summary, "the index changes neither what is found nor how it is reported")
  console.log(`measured: direct workspace grep ${direct.ms} ms; index-backed ${accelerated.ms} ms over ${rows.size} indexed files`) 
  fs.rmSync(root, { recursive: true, force: true })
})