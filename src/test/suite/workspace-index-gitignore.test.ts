import * as assert from "assert"
import BetterSqlite from "better-sqlite3"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { WorkspaceIntelligenceIndex } from "../../extension/workspace-index"

const IGNORED_TREE_FILES = 200

suite("Workspace index gitignore traversal", () =>
{
  let root: string
  let storage: string
  let originalFolders: Array<{ uri: vscode.Uri; name: string }> = []
  let originalProjectHome: string | undefined
  let index: WorkspaceIntelligenceIndex | undefined

  const reconcileGitignore = (target: WorkspaceIntelligenceIndex, uri: vscode.Uri): Promise<void> => (target as unknown as {
    reconcileGitignore: (uri: vscode.Uri) => Promise<void>
  }).reconcileGitignore(uri)

  const waitUntil = async (condition: () => Promise<boolean>) => 
  {
    for (let attempt = 0; attempt < 50 && !(await condition()); attempt++) await new Promise((resolve) => setTimeout(resolve, 200))
  }

  // VS Code ignores workspace-folder updates while a previous one is still unconfirmed by the main thread,
  // so each change is awaited until onDidChangeWorkspaceFolders reports it.
  const updateWorkspaceFolders = async (start: number, deleteCount: number, ...folders: Array<{ uri: vscode.Uri; name: string }>) => 
  {
    let subscription: vscode.Disposable | undefined
    const confirmed = new Promise<void>((resolve) => 
    {
      subscription = vscode.workspace.onDidChangeWorkspaceFolders(() => resolve())
    })
    const changed = vscode.workspace.updateWorkspaceFolders(start, deleteCount, ...folders)
    if (changed) await confirmed
    subscription?.dispose()
    return changed
  }

  /** Every row the index holds for this root, as a workspace-relative POSIX path. */
  const documentPaths = (): string[] => 
  {
    const database = new BetterSqlite(path.join(storage, "project.sqlite"), { readonly: true })
    try 
    {
      const found = database.prepare("SELECT uri FROM documents WHERE skip_reason IS NULL AND error IS NULL").all() as Array<{ uri: string }>
      return found
        .map((row) => vscode.Uri.parse(row.uri).fsPath)
        .map((file) => path.relative(root, file).split(path.sep).join("/"))
        .sort()
    }
    finally
    {
      database.close()
    }
  }

    const skippedPaths = (): string[] =>
    {
      const database = new BetterSqlite(path.join(storage, "project.sqlite"), { readonly: true })
      try
      {
        const found = database.prepare("SELECT uri,skip_reason FROM documents WHERE skip_reason IS NOT NULL").all() as Array<{ uri: string; skip_reason: string }>
        return found
          .map((row) => `${path.relative(root, vscode.Uri.parse(row.uri).fsPath).split(path.sep).join("/")}:${row.skip_reason}`)
          .sort()
      }
      finally
      {
        database.close()
      }
    }

  const hasDocument = async (relative: string): Promise<boolean> => 
  {
    for (let attempt = 0; attempt < 50; attempt++) 
    {
      if (documentPaths().includes(relative)) return true
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return false
  }

  setup(async function () 
  {
    this.timeout(30000)
    root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-gitignore-"))
    storage = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-gitignore-storage-"))
    const inspectedProjectHome = vscode.workspace.getConfiguration("moriarty").inspect<string>("projectHome")
    originalProjectHome = inspectedProjectHome?.globalValue
    await vscode.workspace.getConfiguration("moriarty").update("projectHome", storage, vscode.ConfigurationTarget.Global)
    fs.mkdirSync(path.join(root, "sub"), { recursive: true })
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.mkdirSync(path.join(root, "src", "generated"), { recursive: true })
    fs.mkdirSync(path.join(root, "deep"), { recursive: true })
    fs.mkdirSync(path.join(root, "ignored"), { recursive: true })
    fs.writeFileSync(path.join(root, ".gitignore"), ["ignored/", "*.tmp", "!kept.tmp", "/root-only.txt"].join("\n") + "\n")
    fs.writeFileSync(path.join(root, "kept.tmp"), "export const keptByNegation = true\n")
    fs.writeFileSync(path.join(root, "dropped.tmp"), "export const droppedByWildcard = true\n")
    fs.writeFileSync(path.join(root, "root-only.txt"), "export const rootOnlyMarker = true\n")
    fs.writeFileSync(path.join(root, "sub", "root-only.txt"), "export const nestedRootOnlyMarker = true\n")
    fs.writeFileSync(path.join(root, "src", "main.ts"), "export function indexedSource() { return true }\n")
    fs.writeFileSync(path.join(root, "src", ".gitignore"), "generated/\n")
    fs.writeFileSync(path.join(root, "src", "generated", "out.js"), "export const generatedMarker = true\n")
    fs.writeFileSync(path.join(root, "deep", ".gitignore"), "secret.txt\n")
    fs.writeFileSync(path.join(root, "deep", "secret.txt"), "export const nestedSecretMarker = true\n")
    fs.writeFileSync(path.join(root, "deep", "notes.txt"), "export const nestedNotesMarker = true\n")
    for (let number = 0; number < IGNORED_TREE_FILES; number += 1) 
    {
      fs.writeFileSync(path.join(root, "ignored", `tree-${String(number).padStart(3, "0")}.txt`), "export const ignoredTreeMarker = true\n")
    }
    originalFolders = (vscode.workspace.workspaceFolders ?? []).map((folder) => ({ uri: folder.uri, name: folder.name }))
    const changed = await updateWorkspaceFolders(0, originalFolders.length, { uri: vscode.Uri.file(root), name: "gitignore-root" })
    assert.equal(changed, true)
  })

  teardown(async function () 
  {
    this.timeout(30000)
    index?.dispose()
    index = undefined
    const currentCount = vscode.workspace.workspaceFolders?.length ?? 0
    await updateWorkspaceFolders(0, currentCount, ...originalFolders)
    for (const folder of [root, storage]) fs.rmSync(folder, { recursive: true, force: true })
    await vscode.workspace.getConfiguration("moriarty").update("projectHome", originalProjectHome, vscode.ConfigurationTarget.Global)
  })

  test("decides ignore rules while walking, so an ignored tree is never entered", async function () 
  {
    this.timeout(60000)
    index = new WorkspaceIntelligenceIndex(path.join(storage, "project.sqlite"))
    await index.rebuild()
    const state = index.snapshot
    assert.equal(state.status, "ready")
    // Nine files are yielded: the three .gitignore files, kept.tmp, dropped.tmp,
    // root-only.txt, sub/root-only.txt, src/main.ts and deep/notes.txt. Ignored
    // directories and their content are never yielded.
    assert.equal(state.filesDiscovered, 9)
    // The wildcard, rooted and nested rules record individually excluded files.
    assert.equal(state.filesSkipped, skippedPaths().length, `skipped paths=${skippedPaths().join(",")}`)
    const documents = documentPaths()
    assert.ok(!documents.some((relative) => relative.startsWith("ignored/")), "no row was written for the ignored tree")
    assert.ok(!documents.some((relative) => relative.startsWith("src/generated/")), "no row was written below a nested ignored directory")
    assert.equal((await index.search({ query: "ignoredTreeMarker", mode: "literal" })).total, 0, "ignored content stays outside the index")
    assert.equal((await index.search({ query: "generatedMarker", mode: "literal" })).total, 0, "nested directory content stays outside the index")
    assert.equal((await index.search({ query: "indexedSource", mode: "literal" })).total, 1, "eligible content is still indexed")
  })

  test("keeps a rooted rule anchored to the directory that declared it", async function () 
  {
    this.timeout(60000)
    index = new WorkspaceIntelligenceIndex(path.join(storage, "project.sqlite"))
    await index.rebuild()
    const documents = documentPaths()
    assert.ok(documents.includes("root-only.txt") === false, `the rooted rule excludes the file at its own level; documents=${documents.join(",")}`)
    assert.ok(documents.includes("sub/root-only.txt"), "a rooted rule does not reach a file below another directory")
    assert.equal((await index.search({ query: "nestedRootOnlyMarker", mode: "literal" })).total, 1, "the file below the anchored rule is indexed")
  })

  test("applies a nested rule and honours negation", async function () 
  {
    this.timeout(60000)
    index = new WorkspaceIntelligenceIndex(path.join(storage, "project.sqlite"))
    await index.rebuild()
    const documents = documentPaths()
    assert.ok(documents.includes("kept.tmp"), "a negation re-admits a file the wildcard excluded")
    assert.ok(!documents.includes("dropped.tmp"), `the wildcard still excludes it; documents=${documents.join(",")}`)
    assert.ok(!documents.includes("deep/secret.txt"), "the nested rule excludes its own file")
    assert.ok(documents.includes("deep/notes.txt"), "the nested rule leaves its other files alone")
  })

  test("removes a row a later rule excludes", async function () 
  {
    this.timeout(60000)
    index = new WorkspaceIntelligenceIndex(path.join(storage, "project.sqlite"))
    await index.rebuild()
    assert.ok(documentPaths().includes("deep/notes.txt"), "the file starts out indexed")
    fs.writeFileSync(path.join(root, "deep", ".gitignore"), "secret.txt\nnotes.txt\n")
    await reconcileGitignore(index, vscode.Uri.file(path.join(root, "deep", ".gitignore")))
    await waitUntil(async () => !documentPaths().includes("deep/notes.txt"))
    assert.ok(!documentPaths().includes("deep/notes.txt"), "a rule added after indexing reconciles the row away")
    assert.equal((await index.search({ query: "nestedNotesMarker", mode: "literal" })).total, 0, "the excluded content is no longer searchable")
  })

  test("indexes a file a later rule stops excluding", async function () 
  {
    this.timeout(60000)
    index = new WorkspaceIntelligenceIndex(path.join(storage, "project.sqlite"))
    await index.rebuild()
    assert.ok(!documentPaths().includes("ignored/tree-000.txt"), "the directory starts out excluded")
    fs.writeFileSync(path.join(root, ".gitignore"), "")
    await reconcileGitignore(index, vscode.Uri.file(path.join(root, ".gitignore")))
    assert.ok(await hasDocument("ignored/tree-000.txt"), "an emptied rule file re-admits the files it excluded")
    assert.equal((await index.search({ query: "ignoredTreeMarker", mode: "literal" })).total, IGNORED_TREE_FILES, "the re-admitted tree is indexed")
  })
})