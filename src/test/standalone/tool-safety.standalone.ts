/**
 * What the chat's tools must never do, checked against real files and a
 * real git repository: read what a `.gitignore` hides (through a file
 * read, a search, or git's history), reach outside the workspace, or let
 * one tool's failure end a reply. And what the secret shield owes a tool
 * call: the real value going in, the placeholder going back out.
 */
import * as assert from "node:assert"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { MoriartyProvider } from "../../common/types"
import type { AuthorizationSnapshot, ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import { recordToolResult } from "../../extension/chat/tool-evidence"
import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { mapJsonStrings, shieldClient } from "../../extension/inference/shield"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import { accessTargetsOf } from "../../extension/tools/access-preflight"
import { gitNamedPaths, isProtectedPath, withoutHiddenDiffs } from "../../extension/tools/helpers"
import { contentHash, LineEditError, patchedText, planLineEdits } from "../../extension/tools/line-edit"
import { WorkspaceView } from "../../extension/tools/view"
import { type EditSink,workspaceTools } from "../../extension/tools/workspace"

const write = (root: string, file: string, content: string | Buffer) => 
{
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), content)
}

const monorepo = () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-safety-"))
  write(root, ".gitignore", "*.log\n")
  write(root, "app.log", "TOPSECRET in a log\n")
  write(root, "packages/api/.gitignore", ".env\nsecrets/\n")
  write(root, "packages/api/.env", "API_KEY=TOPSECRET\n")
  write(root, "packages/api/secrets/key.txt", "TOPSECRET\n")
  write(root, "packages/api/src/index.ts", "export const api = 1\n")
  write(root, "packages/web/src/index.ts", "export const web = 1 // TOPSECRET is only a word here\n")
  return root
}

test("explicit ignored reads work while broad discovery stays hidden", async () => 
{
  const root = monorepo()
  const tools = workspaceTools(root)
  for (const hidden of ["packages/api/.env", "packages/api/secrets/key.txt", "app.log"]) 
{
    const read = await tools.run({ name: "read_file", args: { path: hidden } })
    assert.doesNotMatch(read.output, /ignored by \.gitignore/, hidden)
    assert.doesNotMatch(read.output, /cannot be read/, hidden)
  }
  const grep = await tools.run({ name: "grep", args: { pattern: "TOPSECRET" } })
  assert.strictEqual(grep.output, "packages/web/src/index.ts\n1: export const web = 1 // TOPSECRET is only a word here")
  const listed = await tools.run({ name: "list_dir", args: { path: "packages/api" } })
  assert.strictEqual(listed.output, "src/\n.gitignore")
  const found = await tools.run({ name: "find_files", args: { pattern: "**/*" } })
  assert.deepStrictEqual(
    found.output.split("\n"),
    [
      ".gitignore",
      "packages/",
      "packages/api/",
      "packages/api/.gitignore",
      "packages/api/src/",
      "packages/api/src/index.ts",
      "packages/web/",
      "packages/web/src/",
      "packages/web/src/index.ts"
    ],
    "neither the hidden files nor the hidden folder are named"
  )

  const view = new WorkspaceView(root)
  assert.throws(() => view.resolveNew("packages/api/secrets/new.txt"), /ignored by \.gitignore; moriarty does not write there/)
  assert.strictEqual(view.resolveNew("packages/api/src/new.ts"), path.join(root, "packages/api/src/new.ts"))
  assert.deepStrictEqual(
    ["packages/api/.env", "packages/web/.env", "packages/api/src/index.ts", "../outside.ts"].map((file) =>
      view.visible(path.join(root, file))
    ),
    [false, true, true, false],
    "the rule belongs to the folder its .gitignore is in"
  )
})

test("paths resolve inside the workspace only, with a root-relative /path read as the model meant it", async () => 
{
  const root = monorepo()
  const view = new WorkspaceView(root)
  assert.strictEqual(view.resolve("/packages/web/src/index.ts", "file"), path.join(root, "packages/web/src/index.ts"))
  assert.throws(() => view.resolve("/etc/passwd", "file"), /outside the workspace/)
  assert.throws(() => view.resolve("../", "any"), /outside the workspace/)
  assert.throws(() => view.resolveNew("../escape.ts"), /outside the workspace/)
  assert.throws(() => view.resolveNew("packages/api/"), /file path is needed/)
})

test("a folder granted outside the workspace can be read, listed and written into, but not escaped from", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-granted-"))
  const allowed = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-allowed-"))
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-elsewhere-"))
  write(root, "src/main.ts", "export const main = 1\n")
  write(allowed, "notes.md", "notes\n")
  write(allowed, "secret.txt", "TOPSECRET\n")
  write(allowed, ".git/config", "[core]\n")
  write(allowed, "node_modules/dep.js", "export const dep = 1\n")
  write(elsewhere, "private.txt", "nope\n")
  fs.symlinkSync(path.join(elsewhere, "private.txt"), path.join(allowed, "link"))
  const view = new WorkspaceView(root, [], undefined, ["secret.txt"], [allowed])

  assert.strictEqual(view.resolve(path.join(allowed, "notes.md"), "file"), path.resolve(allowed, "notes.md"))
  assert.throws(() => view.resolve(path.join(elsewhere, "private.txt"), "file"), /outside the workspace/, "a folder nobody granted")
  assert.throws(() => view.resolve("/etc/passwd", "file"), /outside the workspace/, "with nothing granted an absolute path is refused as it always was")
  assert.throws(() => view.resolve(path.join(allowed, "link"), "file"), /outside the workspace/, "a link inside the granted folder cannot lead out of it")
  assert.throws(() => view.resolve(path.join(allowed, ".git", "config"), "file"), /ignored and cannot be read/, ".git is read there as it is anywhere else")
  assert.throws(() => view.resolve(path.join(allowed, "node_modules", "dep.js"), "file"), /ignored and cannot be read/)
  assert.throws(() => view.resolve(path.join(allowed, "secret.txt"), "file"), /kept from the agent by the team's rules/)

  assert.strictEqual(view.resolveNew(path.join(allowed, "new.txt")), path.resolve(allowed, "new.txt"))
  assert.throws(() => view.resolveNew(path.join(allowed, "..", "escape.txt")), /outside the workspace/)

  assert.ok(view.visible(path.join(allowed, "notes.md")), "the granted folder is visible")
  assert.ok(!view.visible(path.join(allowed, ".git")), "the rules that hold everywhere hold there too")
  assert.ok(!view.visible(path.join(elsewhere, "private.txt")), "what was not granted stays hidden")
  assert.ok(view.visible(path.join(root, "src/main.ts")), "inside the root nothing changed")

  const shown = path.resolve(allowed, "notes.md").split(path.sep).join("/")
  assert.strictEqual(view.relative(path.join(allowed, "notes.md")), shown, "a granted path is named by where it is, not by a path under the root")
  assert.strictEqual(view.relative(path.join(root, "src/main.ts")), "src/main.ts")
  assert.strictEqual(view.realRelative(path.join(allowed, "notes.md")), path.resolve(fs.realpathSync(allowed), "notes.md").split(path.sep).join("/"))
  assert.strictEqual(view.realRelative(path.join(root, "src/main.ts")), "src/main.ts")

  assert.deepStrictEqual(
    view.entries(allowed).map((entry) => entry.name),
    ["link", "notes.md"],
    "the rules that hold everywhere and the team's rules keep their files out of the listing"
  )
})


test("read_file counts lines as an editor does and never shows a byte-order mark", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-read-"))
  write(root, "three.ts", "a\nb\nc\n")
  write(root, "crlf.ts", "a\r\nb\r\n")
  write(root, "bom.ts", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("const a = 1\n")]))
  write(root, "empty.ts", "")
  const tools = workspaceTools(root)
  const read = async (args: Record<string, string>) => 
{
    const result = await tools.run({ name: "read_file", args })
    return { ...result, output: result.output.split("\n").filter((line) => !line.startsWith("content_hash:")).join("\n") }
  }
  assert.strictEqual((await read({ path: "three.ts" })).output, "three.ts (lines 1–3 of 3)\n1: a\n2: b\n3: c")
  assert.strictEqual((await read({ path: "crlf.ts" })).output, "crlf.ts (lines 1–2 of 2)\n1: a\n2: b")
  assert.strictEqual((await read({ path: "bom.ts" })).output, "bom.ts (lines 1–1 of 1)\n1: const a = 1")
  assert.strictEqual((await read({ path: "empty.ts" })).output, "empty.ts (lines 0–0 of 0)")
  const backwards = await read({ path: "three.ts", start_line: "2", end_line: "1" })
  assert.strictEqual(backwards.failed, true, "an end before the start is contradictory, not a single line")
  assert.match(backwards.output, /end_line 1 is before start_line 2/)
  assert.match((await read({ path: "three.ts", start_line: "9" })).output, /has only 3 lines/)
  // The edit planner sees the same text: line 1 of a file with a mark is still found.
  const edited: string[] = []
  const editing = workspaceTools(root, [], {
    legacyEditFile: true,
    edits: {
      mode: "apply",
      edit: async (_file, replacement) => (edited.push(replacement.text), { ok: true, message: "ok" }),
      create: async () => ({ ok: true, message: "ok" })
    }
  })
  await editing.run({ name: "edit_file", args: { path: "bom.ts", find: "const a = 1", replace: "const a = 2" } })
  assert.deepStrictEqual(edited, ["const a = 2"])
})

test("find_files finds folders too, and a miss points at folders with the word in their name", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-find-"))
  write(root, "src/extension/inference/adapters/http.ts", "x\n")
  write(root, "src/extension/tools/inference-plugins.ts", "x\n")
  const tools = workspaceTools(root)
  const find = (pattern: string) => tools.run({ name: "find_files", args: { pattern } })
  const both = await find("**/*inference*")
  assert.strictEqual(both.output, "src/extension/inference/\nsrc/extension/tools/inference-plugins.ts")
  assert.strictEqual(both.summary, "found files `**/*inference*` · 1 file, 1 folder")
  const miss = await find("src/**/*adapter*.ts")
  assert.strictEqual(miss.output, "No files match. Folders with a similar name: src/extension/inference/adapters/")
  assert.strictEqual((await find("*.rs")).output, "No files match.")
})

test("grep tries a pattern the way the model meant it: as text, or with its backslashes un-doubled", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-grepfix-"))
  write(root, "package.json", "{ \"key\": \"ctrl+i\", \"command\": \"moriarty.edit\" }\n")
  const tools = workspaceTools(root)
  const grep = (pattern: string) => tools.run({ name: "grep", args: { pattern } })
  // `\+` written for the regex, then escaped once more for the JSON it travelled in.
  const doubled = await grep("ctrl\\\\+i")
  assert.strictEqual(
    doubled.output,
    "(Nothing matched as written; these match with each doubled backslash read as one.)\npackage.json\n1: { \"key\": \"ctrl+i\", \"command\": \"moriarty.edit\" }"
  )
  assert.match((await grep("ctrl+i")).output, /^\(Nothing matched as a regular expression; these match the text as written\.\)\npackage\.json\n1: /)
  assert.match((await grep("ctrl\\+i")).output, /^package\.json\n1: /, "a pattern that works as written has no note")
  assert.strictEqual((await grep("alt\\\\+q")).output, "No matches.")
})

test("grep shows a few matches per file so one noisy file does not hide the rest", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-grep-"))
  write(root, "a/noisy.ts", Array.from({ length: 30 }, (_, i) => `const hit${i} = 1`).join("\n"))
  write(root, "b/quiet.ts", "const hit = 2\n")
  write(root, "c/min.js", `${"x".repeat(3000)} hit at the far end of a minified line\n`)
  const grep = await workspaceTools(root).run({ name: "grep", args: { pattern: "hit" } })
  const lines = grep.output.split("\n")
  assert.strictEqual(lines[0], "a/noisy.ts")
  assert.strictEqual(lines[11], "… 20 more in this file")
  assert.deepStrictEqual(lines.slice(12), ["b/quiet.ts", "1: const hit = 2"])
  assert.strictEqual(grep.summary, "searched for `hit` · 31 matches in 2 files", "a match past a line's first 2000 characters is not looked for")

  // More files match than there is room to show: the rest are named with their counts, busiest first.
  const wide = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-grepwide-"))
  for (let i = 0; i < 8; i++) write(wide, `f${i}.ts`, Array.from({ length: i === 7 ? 3 : 9 }, () => "needle").join("\n"))
  const many = (await workspaceTools(wide).run({ name: "grep", args: { pattern: "needle" } })).output.split("\n")
  // 40 lines go to the first files in order; the fifth is cut short and the rest only named.
  assert.deepStrictEqual(many.slice(-3), [
    "4: needle",
    "… 5 more in this file",
    "… also in f5.ts (9), f6.ts (9), f7.ts (3); narrow the pattern or the path"
  ])
})

/** A workspace with a granted folder outside it: the same files, in both. */
const outsideGrep = () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-grepoutside-"))
  const allowed = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-allowed-"))
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-elsewhere-"))
  write(root, "src/main.ts", "needle in the workspace\n")
  write(allowed, "notes/deeper/other.md", "needle in a file below it\nsecond line\n")
  write(allowed, "notes/plan.md", "heading\nneedle in the plan\n")
  // A walk of a granted folder takes every regular file; only `text()` decides which one is worth reading.
  write(allowed, "notes/dep.lock", "needle in a file the search allow-list would skip\n")
  write(elsewhere, "deep/private.md", "needle nobody granted\n")
  fs.symlinkSync(elsewhere, path.join(allowed, "link"))
  return { root, allowed, elsewhere, shown: path.resolve(allowed).split(path.sep).join("/") }
}

test("grep finds lines under an authorized external directory and prints absolute paths", async () => 
{
  const { root, allowed, shown } = outsideGrep()
  const tools = workspaceTools(new WorkspaceView(root, [], undefined, [], [allowed]))
  const grep = await tools.run({ name: "grep", args: { pattern: "needle", path: path.join(allowed, "notes") } })
  assert.strictEqual(
    grep.output,
    [
      `${shown}/notes/deeper/other.md`,
      "1: needle in a file below it",
      "2- second line",
      `${shown}/notes/dep.lock`,
      "1: needle in a file the search allow-list would skip",
      `${shown}/notes/plan.md`,
      "1- heading",
      "2: needle in the plan"
    ].join("\n"),
    "the files below the granted folder are named by where they are, and every regular file is searched"
  )
  assert.strictEqual(grep.summary, `searched for \`needle\` in \`${shown}/notes\` · 3 matches in 3 files`)
  assert.doesNotMatch(grep.output, /main\.ts/, "naming an outside folder searches that folder alone")
  assert.strictEqual(
    (await tools.run({ name: "grep", args: { pattern: "needle" } })).output,
    "src/main.ts\n1: needle in the workspace",
    "a search with no path still searches the workspace as it did"
  )
})

test("grep of a single external file works", async () => 
{
  const { root, allowed, shown } = outsideGrep()
  const tools = workspaceTools(new WorkspaceView(root, [], undefined, [], [allowed]))
  const one = await tools.run({ name: "grep", args: { pattern: "needle", path: path.join(allowed, "notes/plan.md") } })
  assert.strictEqual(one.output, `${shown}/notes/plan.md\n1- heading\n2: needle in the plan`)
  assert.strictEqual(one.summary, `searched for \`needle\` in \`${shown}/notes/plan.md\` · 1 match in 1 file`)
})

test("grep skips .git and node_modules inside an external directory", async () => 
{
  const { root, allowed, shown } = outsideGrep()
  write(allowed, ".git/config", "needle in the git folder\n")
  write(allowed, "node_modules/dep.js", "needle in a dependency\n")
  const tools = workspaceTools(new WorkspaceView(root, [], undefined, [], [allowed]))
  const whole = await tools.run({ name: "grep", args: { pattern: "needle", path: allowed } })
  assert.strictEqual(
    whole.output,
    [
      `${shown}/notes/deeper/other.md`,
      "1: needle in a file below it",
      "2- second line",
      `${shown}/notes/dep.lock`,
      "1: needle in a file the search allow-list would skip",
      `${shown}/notes/plan.md`,
      "1- heading",
      "2: needle in the plan"
    ].join("\n"),
    "the rules that hold everywhere hold there too, and nothing from them is searched or shown"
  )
})

test("grep of an unauthorized directory is refused", async () => 
{
  const { root, allowed, elsewhere } = outsideGrep()
  const tools = workspaceTools(new WorkspaceView(root, [], undefined, [], [allowed]))
  const refused = await tools.run({ name: "grep", args: { pattern: "needle", path: path.join(elsewhere, "deep") } })
  assert.ok(refused.failed, "the call is refused as it always was")
  assert.match(refused.output, /outside the workspace/)
  assert.doesNotMatch(refused.output, /needle/, "nothing from the folder is shown")
})

test("filesUnder(dir, 3) stops at the limit and never follows a symlink", async () => 
{
  const { root, allowed, shown } = outsideGrep()
  write(allowed, "top.txt", "one\n")
  const view = new WorkspaceView(root, [], undefined, [], [allowed])
  const capped = await view.filesUnder(allowed, 3)
  assert.strictEqual(capped.length, 3, "the walk stops at the limit")
  assert.deepStrictEqual(capped, [...capped].sort(), "the paths come back sorted")
  assert.ok(capped.every((file) => file.startsWith(`${path.resolve(allowed)}${path.sep}`)), "every path is inside the granted folder")
  assert.deepStrictEqual(
    await view.filesUnder(allowed),
    [
      `${shown}/notes/deeper/other.md`,
      `${shown}/notes/dep.lock`,
      `${shown}/notes/plan.md`,
      `${shown}/top.txt`
    ],
    "the link is neither a file nor a folder here, so nothing below it is reached through it"
  )
  assert.deepStrictEqual(await view.filesUnder(path.join(allowed, "notes/plan.md")), [path.resolve(allowed, "notes/plan.md")], "a file is its own one entry")
  assert.deepStrictEqual(await view.files(), [path.join(root, "src/main.ts")], "files() is still the workspace's own walk")
})


const repoWithHistory = () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-githist-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
  git("init", "-q")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "T")
  // The user's own settings must not be able to change what the filter reads.
  git("config", "diff.noprefix", "true")
  git("config", "color.ui", "always")
  write(root, ".env", "API_KEY=sk-live-oldsecret\n")
  write(root, "src/a.ts", "export const a = 1\n")
  git("add", ".")
  git("commit", "-qm", "first, with the env file by mistake")
  git("rm", "-q", "--cached", ".env")
  write(root, ".gitignore", ".env\n")
  write(root, "src/a.ts", "export const a = 2\n")
  git("add", ".")
  git("commit", "-qm", "stop tracking .env")
  return root
}

test("git does not hand over what .gitignore hides: not from history, not by name", async () => 
{
  const tools = workspaceTools(repoWithHistory())
  const log = await tools.run({ name: "git", args: { args: "log -p" } })
  assert.ok(!log.output.includes(String.fromCharCode(27)), "no colour codes, whatever the user's configuration says")
  assert.match(log.output, /diff --git a\/\.env b\/\.env\n\(not shown: the file is outside the workspace or ignored by \.gitignore\)/)
  assert.match(log.output, /-export const a = 1\n\+export const a = 2/, "the rest of the history is all there")
  assert.match(log.summary, /files? left out/)

  for (const args of ["show HEAD~1:.env", "show HEAD~1:./.env", "log -p -- .env", "blame HEAD~1 -- .env"]) 
{
    const refused = await tools.run({ name: "git", args: { args } })
    assert.match(refused.output, /\.env is outside the workspace or ignored by \.gitignore/, args)
    assert.ok(refused.failed)
  }
  for (const args of ["diff --no-index /etc/passwd /dev/null", "blame --contents /etc/passwd src/a.ts", "log -p --no-prefix"]) 
{
    const refused = await tools.run({ name: "git", args: { args } })
    assert.match(refused.output, /is not allowed in git here/, args)
  }
  assert.match((await tools.run({ name: "git", args: { args: "shortlog -sn" } })).output, /2\tT/, "shortlog does not hang on standard input")
})

test("git cannot be talked into reading outside the workspace or around .gitignore", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-gitbypass-"))
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-outside-")), "creds.txt")
  fs.writeFileSync(outside, "aws_secret=OUTSIDE-SECRET\n")
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim()
  git("init", "-q")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "T")
  write(root, "src/a.ts", "export const a = 1\n")
  write(root, "config/prod.json", "{\"password\": \"TRACKED-SECRET-1\"}\n")
  git("add", ".")
  git("commit", "-qm", "first")
  const first = git("rev-parse", "HEAD:config/prod.json")
  write(root, "config/prod.json", "{\"password\": \"TRACKED-SECRET-2\"}\n")
  git("commit", "-qam", "second")
  const second = git("rev-parse", "HEAD:config/prod.json")
  // Ignored from now on, but still in the index and the history.
  write(root, ".gitignore", "/config/prod.json\n.env\n")
  write(root, ".env", "TOKEN=UNTRACKED-SECRET\n")
  const tools = workspaceTools(root)
  const run = (args: string) => tools.run({ name: "git", args: { args } })

  for (const args of [
    `diff /dev/null ${outside}`,
    `diff --stat ${outside} src/a.ts`,
    `blame --conten=${outside} src/a.ts`,
    `blame --ignore-revs-file=${outside} src/a.ts`,
    `blame -S ${outside} src/a.ts`,
    `show ${first}`,
    `diff ${first} ${second}`,
    "show --relative=config HEAD",
    "show --rel=config HEAD",
    "show :0:config/prod.json",
    "show HEAD:./config/./prod.json",
    "show HEAD:src/../config/prod.json",
    "status --ignored",
    "ls-files -o -i --exclude-standard",
    "log -p -- ./config/prod.json",
    "diff ../",
    "log config/prod.json"
  ]) 
{
    const result = await run(args)
    assert.ok(result.failed, args)
    assert.doesNotMatch(result.output, /SECRET/, args)
    assert.match(result.output, /not allowed in git here|outside the workspace|ignored by \.gitignore|contents by id/, args)
  }
  const listed = await run("ls-files -s")
  assert.doesNotMatch(listed.output, /prod\.json|${first}/, "an ignored file's object id is not handed out")
  assert.match(listed.output, /src\/a\.ts/)
  assert.match(listed.summary, /1 file left out/)
  const untracked = await run("ls-files -o")
  assert.doesNotMatch(untracked.output, /\.env/)
  const history = await run("log -p")
  assert.doesNotMatch(history.output, /TRACKED-SECRET/)

  // What the tool is for still works.
  assert.match((await run("show HEAD:src/a.ts")).output, /export const a = 1/)
  assert.match((await run("show ./src/a.ts")).output, /exit code/, "a path that is not hidden goes through")
  assert.match((await run("log --oneline -2")).output, /second\n.*first/)
  assert.match((await run("diff HEAD~1 HEAD --stat")).output, /exit code 0/)
  assert.ok(!(await run("show HEAD --stat")).failed, "a commit by id is not a file's contents")
  assert.ok(!(await run("log --ignore-all-space -1")).failed, "an option that only starts like a refused one is fine")
  assert.ok(!(await run("diff --text HEAD~1 HEAD")).failed, "diff --text is an option of its own, not --textconv")
  assert.doesNotMatch((await run("blame --ignore-rev HEAD src/a.ts")).output, /not allowed in git here/)
})

test("create_file path resolution allows existing tracked and untracked regular files", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-create-existing-"))
  execFileSync("git", ["init", "-q"], { cwd: root })
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root })
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root })
  write(root, "tracked.txt", "tracked\n")
  execFileSync("git", ["add", "tracked.txt"], { cwd: root })
  execFileSync("git", ["commit", "-qm", "tracked"], { cwd: root })
  write(root, "untracked.txt", "untracked\n")

  const view = new WorkspaceView(root)
  assert.equal(view.resolveNew("tracked.txt"), path.join(root, "tracked.txt"))
  assert.equal(view.resolveNew("untracked.txt"), path.join(root, "untracked.txt"))
  assert.throws(() => view.resolveNew(""), /A file path is needed/)
})

test("a link is judged by where it leads, and protected files in any case", () => 
{
  const root = monorepo()
  fs.symlinkSync(path.join(root, "packages/api/.env"), path.join(root, "envlink"))
  write(root, ".vscode/settings.json", "{}\n")
  fs.symlinkSync(path.join(root, ".vscode"), path.join(root, "cfg"))
  const view = new WorkspaceView(root)
  assert.throws(() => view.resolve("envlink", "file"), /leads to a path ignored by \.gitignore/)
  assert.strictEqual(view.realRelative(path.join(root, "cfg/settings.json")), ".vscode/settings.json")
  assert.strictEqual(view.realRelative(path.join(root, "cfg/new/tasks.json")), ".vscode/new/tasks.json", "and for a file not made yet")
  assert.strictEqual(view.realRelative(path.join(root, "src/a.ts")), "src/a.ts")
  for (const file of [".VSCode/settings.json", ".GITIGNORE", "packages/a/.GitIgnore", "team.code-workspace"]) 
{
    assert.ok(isProtectedPath(file), file)
  }
  // A link at a new file's path, even one that leads nowhere, would be written through.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-dangle-"))
  fs.symlinkSync(path.join(outside, "target.txt"), path.join(root, "dangling.txt"))
  assert.throws(() => view.resolveNew("dangling.txt"), /already exists/)
  fs.symlinkSync(path.join(outside, "missing-dir"), path.join(root, "gone"))
  assert.throws(() => view.resolveNew("gone/new.ts"), /outside the workspace/)
  assert.strictEqual(fs.existsSync(path.join(outside, "target.txt")), false)
})

test("with one package of a repository open, git keeps to that package", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-gitsub-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
  git("init", "-q")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "T")
  write(root, "packages/app/src/a.ts", "export const a = 1\n")
  write(root, "packages/other/secret.ts", "export const key = \"sibling-only\"\n")
  git("add", ".")
  git("commit", "-qm", "first")
  const tools = workspaceTools(path.join(root, "packages", "app"))
  const log = await tools.run({ name: "git", args: { args: "log -p" } })
  assert.doesNotMatch(log.output, /sibling-only/)
  assert.match(log.output, /\+export const a = 1/)
  for (const args of ["show HEAD:packages/other/secret.ts", "log -p -- ../other/secret.ts", "log -p -- :/packages/other/secret.ts", "ls-files -- :(top)packages/other", "show HEAD:../other/secret.ts", "blame ../other/secret.ts"]) 
{
    const refused = await tools.run({ name: "git", args: { args } })
    assert.match(refused.output, /outside the workspace/, args)
  }
  assert.match((await tools.run({ name: "git", args: { args: "show HEAD:packages/app/src/a.ts" } })).output, /export const a = 1/)
  assert.match((await tools.run({ name: "git", args: { args: "log --oneline -- src/a.ts" } })).output, /first/)
})

test("the pieces git's filter is made of", () => 
{
  assert.deepStrictEqual(gitNamedPaths(["show", "HEAD~1:.env", "v1:./src/a.ts"]), [
    { path: ".env", inRepo: true },
    { path: "src/a.ts", inRepo: false }
  ])
  assert.deepStrictEqual(gitNamedPaths(["log", "-p", "--", "a.ts", "b.ts"]).map((p) => p.path), ["a.ts", "b.ts"])
  assert.deepStrictEqual(gitNamedPaths(["blame", "-L", "1,2", "src/a.ts"]).map((p) => p.path), ["1,2", "src/a.ts"])
  assert.deepStrictEqual(gitNamedPaths(["diff", "main..feature"]), [])
  const merged = "diff --cc secret.env\nindex 1,2..3\n@@@ -1 -1 +1 @@@\n- a\n -b\n++c\ndiff --git a/ok.ts b/ok.ts\n+fine\n"
  assert.deepStrictEqual(withoutHiddenDiffs(merged, (file) => file.endsWith(".env")), {
    text: "diff --cc secret.env\n(not shown: the file is outside the workspace or ignored by .gitignore)\ndiff --git a/ok.ts b/ok.ts\n+fine\n",
    dropped: 1
  })
  assert.deepStrictEqual(withoutHiddenDiffs("M src/a.ts\n", () => true), { text: "M src/a.ts\n", dropped: 0 })
})

test("git is offered only inside a repository", () => 
{
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-nogit-"))
  assert.ok(!workspaceTools(plain).tools.some((tool) => tool.name === "git"))
  assert.ok(workspaceTools(repoWithHistory()).tools.some((tool) => tool.name === "git"))
})

test("the files an edit must not change unreviewed", () => 
{
  assert.deepStrictEqual(
    [".vscode/settings.json", "packages/a/.vscode/tasks.json", ".gitignore", "packages/a/.gitignore", "src/.vscode.ts", "docs/gitignore.md", ".vscodeignore"].map(
      isProtectedPath
    ),
    [true, true, true, true, false, false, false]
  )
})

test("a tool that throws gives the model an error to read; it does not end the reply", async () => 
{
  const root = monorepo()
  const tools = workspaceTools(root, [], {
    legacyEditFile: true,
    edits: {
      mode: "apply",
      edit: async () => 
{
        throw new Error("the editor fell over\nat line 2 of a stack")
      },
      create: async () => ({ ok: true, message: "ok" })
    }
  })
  const result = await tools.run({
    name: "edit_file",
    args: { path: "packages/api/src/index.ts", find: "api = 1", replace: "api = 2" }
  })
  assert.deepStrictEqual(result, {
    output: "edit_file could not run: the editor fell over",
    summary: "edit_file failed · the editor fell over",
    failed: true
  })
})

const PRIVATE_KEY = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\"IBAAKCAQEA\\x\n-----END RSA PRIVATE KEY-----"
const TOKEN = `ghp_${"a1B2".repeat(9)}`

test("the shield gives a tool the real value and sends the model's own calls back redacted", async () => 
{
  const seen: ChatRequest[] = []
  const inner = {
    id: "hosted",
    chat(request: ChatRequest) 
{
      seen.push(structuredClone(request))
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        // The model edits the line it was shown, placeholders and all.
        yield {
          content: "",
          finishReason: "stop",
          toolCalls: [
            {
              id: "c1",
              name: "edit_file",
              arguments: JSON.stringify({
                path: "config.ts",
                find: "token = \"REDACTED_GITHUB_TOKEN_1\"",
                replace: "token = process.env.TOKEN // was REDACTED_GITHUB_TOKEN_1\nkey: REDACTED_PRIVATE_KEY_1"
              })
            }
          ]
        }
      })()
    }
  } as unknown as InferenceClient
  const shielded = shieldClient(inner, { provider: "anthropic", label: "A" } as MoriartyProvider)
  const messages = [
    { role: "user", content: "Move the token to the environment." },
    { role: "tool", tool_call_id: "c0", content: `1: const token = "${TOKEN}"\n2: const key = \`${PRIVATE_KEY}\`` }
  ] as unknown as ChatRequest["messages"]

  const chunks: ChatChunk[] = []
  for await (const chunk of shielded.chat({ model: "m", messages })) chunks.push(chunk)
  assert.doesNotMatch(JSON.stringify(seen[0]), /ghp_|MIIEow/, "the provider never sees the values")
  const args = JSON.parse(chunks[0].toolCalls?.[0].arguments ?? "{}")
  assert.strictEqual(args.find, `token = "${TOKEN}"`, "the edit can find the real line in the file")
  assert.ok(args.replace.endsWith(`key: ${PRIVATE_KEY}`), "a value with line breaks and quotes comes back as valid JSON")

  // The loop sends the call back as part of the conversation: redacted again.
  const next = [
    ...messages,
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "edit_file", arguments: chunks[0].toolCalls?.[0].arguments } }]
    }
  ] as unknown as ChatRequest["messages"]
  for await (const chunk of shielded.chat({ model: "m", messages: next })) void chunk
  const sentBack = JSON.stringify(seen[1].messages)
  assert.doesNotMatch(sentBack, /ghp_|MIIEow/)
  assert.match(sentBack, /REDACTED_GITHUB_TOKEN_1/)
})

test("JSON strings are changed one by one; text that is not JSON is changed whole", () => 
{
  const upper = (text: string) => text.toUpperCase()
  assert.strictEqual(mapJsonStrings("{\"a\":\"x\",\"b\":[\"y\",1,{\"c\":\"z\"}],\"n\":null}", upper), "{\"a\":\"X\",\"b\":[\"Y\",1,{\"c\":\"Z\"}],\"n\":null}")
  assert.strictEqual(mapJsonStrings("not json {", upper), "NOT JSON {")
})

test("full_line with a range says how to ask for it instead of failing silently", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-retry-"))
  write(root, "workspace.ts", "const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\nconst e = 5\n")
  const tools = workspaceTools(root)
  const read = (args: Record<string, string>) => tools.run({ name: "read_file", args: { path: "workspace.ts", ...args } })

  const range = await read({ start_line: "2", end_line: "4", full_line: "true" })
  assert.strictEqual(range.failed, true)
  assert.match(range.output, /For a range, drop full_line and pass start_line and end_line/)

  const single = await read({ start_line: "2", full_line: "true" })
  assert.notStrictEqual(single.failed, true, "full_line with one start_line is the valid form")
  assert.match(single.output, /const b = 2/)
})

test("a bare TODO or internal identifier is refused by search and grep, while a longer query containing one still runs", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-uuid-"))
  write(root, "src/a.ts", "const note = \"3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b\"\n")
  const tools = workspaceTools(root, [], { workspaceSearch: { search: async () => ({ results: [], total: 0 }) } })
  const id = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b"

  const grep = await tools.run({ name: "grep", args: { pattern: id } })
  assert.strictEqual(grep.failed, true)
  assert.match(grep.output, /internal identifier, not workspace text/)
  const search = await tools.run({ name: "search_workspace", args: { query: id } })
  assert.strictEqual(search.failed, true)
  assert.match(search.output, /internal identifier, not workspace text/)

  const inText = await tools.run({ name: "grep", args: { pattern: `note = "${id}"` } })
  assert.notStrictEqual(inText.failed, true, "an identifier inside workspace text is an ordinary pattern")
  assert.match(inText.output, /src\/a\.ts/)
  const longSearch = await tools.run({ name: "search_workspace", args: { query: `note ${id}` } })
  assert.doesNotMatch(longSearch.output, /internal identifier/, "a query that only contains an identifier is not refused")
})

test("a git command through bash is not intercepted, and the native tool's own reads stay allowed", async () => 
{
  const root = repoWithHistory()
  const asked: string[] = []
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
  const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [root], grantedAt: new Date().toISOString() }
  const config = { defaultSessionMode: "single", experimentalConcurrency: false, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1, maxConcurrentExecutionsPerProject: 4, maxForegroundExecutionsPerSession: 1, maxOutputCaptureBytesPerExecution: 100000, maxOutputPreviewChars: 4000, executionTimeoutMs: 3000, toolCallWaitMs: 1000, hostWaitTimeoutMs: 1000, mutationConcurrency: "serialize_mutating", nativeToolPreference: "off", terminalPresentation: "none", recovery: "host_restart_lost", platformTarget: "linux", synchronousWait: { allowanceMs: 1000, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false } } as unknown as ManagedCommandConfig
  const engine = {
    start: async (request: { command: string }) => { asked.push(request.command); return { executionId: "execution-git", invocationId: "inv-git", sessionId: "session-git", scope, command: request.command, cwd: root, state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: 20, stderr: 0, terminal: 0 } } },
    readOutputBytes: async () => ({ executionId: "execution-git", state: "exited", chunks: [{ stream: "stdout", bytes: Buffer.from("ran git log"), text: "ran git log", byteOffset: 0, byteLength: 11 }], nextCursor: { stdout: 11, stderr: 0, terminal: 0 }, capturedComplete: "complete" }),
    sessions: { list: async () => [], create: async () => ({ sessionId: "session-git" }), close: async () => undefined, get: async () => undefined }
  } as never
  const tools = workspaceTools(root, [], { managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } })
  const throughShell = await tools.run({ name: "bash", args: { expression: 'bash.run({"command":"git log --oneline -1"})' } })
  assert.ok(!throughShell.failed, throughShell.output)
  assert.match(throughShell.output, /ran git log/, "the managed Bash route executes the Git shell command")
  assert.deepStrictEqual(asked, ["git log --oneline -1"], "nothing classified, redirected or refused it")
  // The shell route remains managed Bash; a shell git names no separate Git authorization request.
  assert.deepStrictEqual(accessTargetsOf("bash", { expression: 'bash.run({"command":"git commit -m x"})' }, root), [], "no Git request is claimed for a shell command")
  const throughGitTool = await tools.run({ name: "git", args: { args: "log -1 --format=%s" } })
  assert.ok(!throughGitTool.failed, throughGitTool.output)
  assert.match(throughGitTool.output, /stop tracking \.env/, "the read-only contract still answers for history")
})

test("Stage 11: an observation id conveys no permission, and a stale fingerprint refuses a write before anything is applied", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-safety-permissions-"))
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  fs.writeFileSync(path.join(root, "src", "one.ts"), "export const one = 1\n")
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage11-permissions", writer: "stage11-permissions" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const access = await repository.evidenceAccess(scope)
    const tools = workspaceTools(root)
    const read = { name: "read_file", args: { path: "src/one.ts" } }
    const recorded = await recordToolResult({ repository, scope }, read, await tools.run(read), { invocationId: "stage11-permissions-read" })
    // The other project exists, so the refusal is a scope decision, not an absent row.
    await repository.getList({ projectFingerprint: "another-project-fingerprint", conversationId: "another-project" })
    assert.equal((await access.get(recorded.id)).access, "found", "the owner project can still read what it recorded")
    const foreign = await repository.evidenceAccess({ projectFingerprint: "another-project-fingerprint", writer: "another" })
    const crossProject = await foreign.get(recorded.id)
    assert.equal(crossProject.access, "missing", "the other project holds nothing for that id and is not told what it is")
    assert.ok(!JSON.stringify(crossProject).includes("one.ts"), "and the answer names no file it cannot name")
    const sink: EditSink = {
      mode: "apply",
      read: async (target) => fs.existsSync(target) ? fs.readFileSync(target, "utf8") : undefined,
      edit: async () => ({ ok: false, message: "exact-text editing is not exercised here" }),
      editLines: async (file, request) => 
{
        const text = fs.readFileSync(file, "utf8")
        const patched = patchedText(text, await planLineEdits(text, request))
        fs.writeFileSync(file, patched)
        return { ok: true, message: "applied", contentHash: await contentHash(patched), contentSource: "disk" }
      },
      create: async () => ({ ok: false, message: "exact-text editing is not exercised here" })
    }
    const refused = await workspaceTools(root, [], { edits: sink }).run({ name: "edit_lines", args: { path: "src/one.ts", expected_hash: "xxh64:0000000000000000", edits: [{ operation: "replace", line: 1, content: ["changed"] } ] } })
    assert.ok(refused.failed, `a fingerprint that does not match is refused: ${refused.output}`)
    const refusal = JSON.parse(refused.output) as { ok: boolean; error?: { code?: string; message?: string } }
    assert.equal(refusal.error?.code, "stale_hash", "the refusal is reported as a stale fingerprint, not as a applied edit")
    assert.match(String(refusal.error?.message ?? ""), /nothing was changed|no changes were applied/, "and it says plainly that nothing ran")
    const refusedEdit = await planLineEdits("export const one = 1\n", { expected_hash: "xxh64:0000000000000000", edits: [{ operation: "replace", line: 1, content: ["changed"] }] }).catch((error) => error)
    assert.ok(refusedEdit instanceof LineEditError, "the write path itself refuses a fingerprint that no longer matches")
    assert.match(String((refusedEdit as LineEditError).detail.recovery ?? ""), /fresh authorized read is required before relying on this record or editing/, "and the guidance says the next step is an authorized read, not a retry with the old hash")
    assert.equal(fs.readFileSync(path.join(root, "src", "one.ts"), "utf8"), "export const one = 1\n", "nothing was applied")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
