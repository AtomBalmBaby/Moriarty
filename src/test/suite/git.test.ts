import * as assert from "assert"
import { execFileSync } from "child_process"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"

import { contentDigest, createGitBaselineStore } from "../../extension/git/baseline"
import { createGitConfigSource } from "../../extension/git/config"
import { createGitOwnershipStore, type GitOwnershipIndex } from "../../extension/git/ownership"
import { parseGitHubRemote } from "../../extension/review/git"
import { AccessStore } from "../../extension/tools/access-grants"
import { createAccessPreflight } from "../../extension/tools/access-preflight"
import { WorkspaceView } from "../../extension/tools/view"
import { workspaceTools } from "../../extension/tools/workspace"

suite("Git remotes", () => 
{
  test("parses the URL forms git accepts", () => 
{
    const expected = { owner: "AtomBalmBaby", repo: "moriarty" }
    for (const url of [
      "https://github.com/AtomBalmBaby/moriarty.git",
      "https://github.com/AtomBalmBaby/moriarty",
      "https://github.com/AtomBalmBaby/moriarty/",
      "git@github.com:AtomBalmBaby/moriarty.git",
      "ssh://git@github.com/AtomBalmBaby/moriarty.git",
      "https://user@github.com/AtomBalmBaby/moriarty.git\n"
    ]) 
{
      assert.deepStrictEqual(parseGitHubRemote(url), expected, url)
    }
  })

  test("ignores remotes that are not on GitHub", () => 
{
    assert.strictEqual(parseGitHubRemote("git@gitlab.com:a/b.git"), undefined)
    assert.strictEqual(parseGitHubRemote("https://example.com/github.com/x"), undefined)
    assert.strictEqual(parseGitHubRemote(""), undefined)
  })
})

suite("Git dispatch in the extension host", () => 
{
  const scratchRepository = (prefix: string): string => 
{
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString()
    git("init", "-q")
    git("config", "user.name", "T")
    git("config", "user.email", "t@example.com")
    fs.writeFileSync(path.join(root, "a.ts"), "original")
    git("add", ".")
    git("commit", "-qm", "first")
    // The Moriarty Git email is resolved at execution time, so this scratch project supplies one.
    fs.mkdirSync(path.join(root, ".moriarty"), { recursive: true })
    fs.writeFileSync(path.join(root, ".moriarty", "config.json"), JSON.stringify({ git: { identity: { email: "moriarty@example.com" } } }))
    return root
  }

  const jsonOf = (output: string): Record<string, unknown> => JSON.parse(output) as Record<string, unknown>

  test("one tool name, and a real repository read asks for no approval", async () => 
{
    const root = scratchRepository("moriarty-git-harness-read-")
    const view = new WorkspaceView(root, [], undefined, [], [], () => [])
    const store = new AccessStore(undefined, "harness")
    const preflight = createAccessPreflight({ store, view, approve: async (prompt) => prompt.access === "write" ? { target: "exact", lifetime: "once" } : "deny" })
    const asked: string[] = []
    const tools = workspaceTools(view, [], {
      access: preflight,
      gitOptions: {
        configSource: createGitConfigSource(root),
        conversationId: "git-harness-read",
        policy: { restrictions: {}, approve: async (request) => 
{
 asked.push(request.kind); return false 
} }
      }
    })
    assert.strictEqual(tools.tools.filter((tool) => tool.name === "git").length, 1, "no second git entry in the inventory")
    fs.writeFileSync(path.join(root, "a.ts"), "original\nthe session's line")
    const indexBefore = fs.readFileSync(path.join(root, ".git", "index"))
    const status = await tools.run({ name: "git", args: { operation: "status" } })
    assert.ok(!status.failed, status.output)
    const unproven = await tools.run({ name: "git", args: { operation: "prepare_commit", paths: ["a.ts"], message: "not this session's work" } })
    assert.ok(unproven.failed, JSON.stringify(unproven))
    // Nothing this session did is taken as work without an authorisation that names this call's paths.
    assert.match(String(unproven.output), /no authorisation covers this call/, "staging is refused without an authorisation covering this call")
    assert.ok(fs.readFileSync(path.join(root, ".git", "index")).equals(indexBefore), "a refused staging leaves the index exactly as it was")
    assert.strictEqual(execFileSync("git", ["log", "--format=%H"], { cwd: root, stdio: "pipe" }).toString().trim().split("\n").length, 1, "and nothing was committed")
    const unprepared = await tools.run({ name: "git", args: { operation: "commit", operationId: "never-prepared" } })
    assert.ok(unprepared.failed, JSON.stringify(unprepared))
    assert.match(JSON.stringify(unprepared), /git_commit_not_prepared|git_commit_not_authorized|permission_denied/, "a commit runs only an operation this stage prepared for this call: " + JSON.stringify(unprepared))
    assert.ok(fs.readFileSync(path.join(root, ".git", "index")).equals(indexBefore), "the user's index was never written")
    const commits = execFileSync("git", ["log", "--format=%H"], { cwd: root, stdio: "pipe" }).toString().trim().split("\n")
    assert.strictEqual(commits.length, 1, "and nothing was committed")
    fs.rmSync(root, { recursive: true, force: true })
  })

  test("a host fact lets the same call stage by name, and the commit is still asked for on its own", async () => 
{
    const root = scratchRepository("moriarty-git-harness-fact-")
    const view = new WorkspaceView(root, [], undefined, [], [], () => [])
    const store = new AccessStore(undefined, "harness")
    const preflight = createAccessPreflight({ store, view, approve: async (prompt) => prompt.access === "write" ? { target: "exact", lifetime: "once" } : "deny" })
    const asked: string[] = []
    const conversation = "git-harness-fact"
    const source = createGitConfigSource(root)
    const baselines = createGitBaselineStore(source, { hostKey: "harness" }, {})
    const ownership = createGitOwnershipStore(baselines)
    await baselines.capture(conversation, root)
    const read = ownership.for(conversation)
    assert.ok(!("code" in read), JSON.stringify(read))
    const index = read as GitOwnershipIndex
    fs.writeFileSync(path.join(root, "a.ts"), "original\nthe session's line")
    const noted = index.note({ conversationId: conversation, path: "a.ts", provenance: "native_edit", postDigest: contentDigest("original\nthe session's line") })
    assert.ok(!("code" in noted), JSON.stringify(noted))
    const tools = workspaceTools(view, [], {
      access: preflight,
      gitOptions: {
        configSource: source,
        baselines,
        ownership,
        conversationId: conversation,
        hostKey: "harness",
        policy: { restrictions: {}, approve: async (request) => 
{
 asked.push(request.kind); return false 
} }
      }
    })
    const indexBefore = fs.readFileSync(path.join(root, ".git", "index"))
    const prepared = await tools.run({ name: "git", args: { operation: "prepare_commit", paths: ["a.ts"], message: "the session's line" } })
    assert.ok(!prepared.failed, JSON.stringify(prepared))
    assert.equal(jsonOf(prepared.output).kind, "git_commit_prepared", "the scope is prepared in the private copy")
    assert.deepStrictEqual(asked, [], "preparing asks for no approval")
    const refused = await tools.run({ name: "git", args: { operation: "commit", operationId: jsonOf(prepared.output).operationId as string } })
    assert.ok(refused.failed, JSON.stringify(refused))
    assert.match(JSON.stringify(refused), /git_approval_required/, "the commit is refused until its own request is answered")
    assert.deepStrictEqual(asked, ["commit"], "the host was asked for the commit, and for nothing before it")
    assert.ok(fs.readFileSync(path.join(root, ".git", "index")).equals(indexBefore), "the user's index is still exactly what it was")
    const commits = execFileSync("git", ["log", "--format=%H"], { cwd: root, stdio: "pipe" }).toString().trim().split("\n")
    assert.strictEqual(commits.length, 1, "nothing landed while approval was pending")
    fs.rmSync(root, { recursive: true, force: true })
  })
})
