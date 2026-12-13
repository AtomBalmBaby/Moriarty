import BetterSqlite from "better-sqlite3"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { fingerprintContent, setContentHashAlgorithmProvider } from "../../extension/tools/fingerprint"
import { type FingerprintCandidates,normalizeFingerprint, resolveSourceTarget } from "../../extension/tools/source-resolver"
import { WorkspaceView } from "../../extension/tools/view"

const roots: string[] = []
process.once("exit", () => 
{
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})

const fixture = (files: Record<string, string>) => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-source-resolver-"))
  for (const [name, text] of Object.entries(files)) 
{
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
  }
  roots.push(root)
  return { root, view: new WorkspaceView(root) }
}

test("normal path resolution stays available and stale hashes return stale_hash", async () => 
{
  const { root, view } = fixture({ "a.ts": "same\n" })
  const hash = await fingerprintContent("same\n")
  const exact = await resolveSourceTarget({ view }, {
    tool: "edit_lines",
    args: { path: "a.ts", expected_hash: hash },
    kind: "write",
    operation: "edit"
  })

  assert.equal(exact.ok, true)
  if (exact.ok) assert.equal(exact.via, "path")

  const stale = await resolveSourceTarget({ view }, {
    tool: "edit_lines",
    args: { path: "a.ts", expected_hash: await fingerprintContent("old\n") },
    kind: "write",
    operation: "edit"
  })
  assert.equal(stale.ok, false)
  if (!stale.ok) assert.equal(stale.detail.code, "stale_hash")
  fs.rmSync(root, { recursive: true, force: true })
})

test("missing, malformed and conflicting edit targets are rejected precisely", async () => 
{
  const { view } = fixture({ "a.ts": "a\n", "b.ts": "b\n" })
  const missing = await resolveSourceTarget({ view }, {
    tool: "edit_lines",
    args: { path: "a.ts" },
    kind: "write",
    operation: "edit"
  })
  assert.equal(missing.ok, false)
  if (!missing.ok) 
{
    assert.equal(missing.detail.code, "missing_target")
    assert.equal(missing.detail.required_argument, "expected_hash")
  }

  const malformed = await resolveSourceTarget({ view }, {
    tool: "edit_lines",
    args: { path: "a.ts", expected_hash: "not-a-fingerprint" },
    kind: "write",
    operation: "edit"
  })
  assert.equal(malformed.ok, false)
  if (!malformed.ok) assert.equal(malformed.detail.code, "invalid_hash")

  const conflict = await resolveSourceTarget({ view }, {
    tool: "edit_lines",
    args: { path: "a.ts", expected_hash: await fingerprintContent("b\n") },
    kind: "write",
    operation: "edit"
  })
  assert.equal(conflict.ok, false)
  if (!conflict.ok) assert.equal(conflict.detail.code, "stale_hash")
})

test("hash-only resolution requires exactly one current authorized match", async () => 
{
  const { view } = fixture({ "a.ts": "same\n", "b.ts": "other\n" })
  const hash = await fingerprintContent("same\n")
  const index: FingerprintCandidates = {
    candidatesFor: async () => ["/definitely/a.ts"],
    coverage: async () => ({ complete: true, fresh: true })
  }
  index.candidatesFor = async () => [path.join(view.root, "a.ts")]

  const unique = await resolveSourceTarget({ view, index }, {
    tool: "edit_lines",
    args: { expected_hash: hash },
    kind: "write",
    operation: "edit"
  })
  assert.equal(unique.ok, true)
  if (unique.ok) assert.equal(unique.path, "a.ts")

  const ambiguousIndex: FingerprintCandidates = {
    candidatesFor: async (fingerprint) => fingerprint === hash
      ? [path.join(view.root, "a.ts"), path.join(view.root, "a.ts")]
      : [],
    coverage: async () => ({ complete: true, fresh: true })
  }
  fs.writeFileSync(path.join(view.root, "b.ts"), "same\n")
  ambiguousIndex.candidatesFor = async () => [path.join(view.root, "a.ts"), path.join(view.root, "b.ts")]
  const ambiguous = await resolveSourceTarget({ view, index: ambiguousIndex }, {
    tool: "edit_lines",
    args: { expected_hash: hash },
    kind: "write",
    operation: "edit"
  })
  assert.equal(ambiguous.ok, false)
  if (!ambiguous.ok) 
{
    assert.equal(ambiguous.detail.code, "ambiguous_hash")
    assert.deepEqual(ambiguous.detail.candidates, ["a.ts", "b.ts"])
  }
})

test("genuinely incomplete database coverage reports affected records instead of workspace size", async () => 
{
  const { view } = fixture({ "a.ts": "same\n", "b.ts": "same\n" })
  const hash = await fingerprintContent("same\n")
  const index: FingerprintCandidates = {
    candidatesFor: async () => [path.join(view.root, "a.ts")],
    coverage: async () => ({
      complete: false,
      fresh: false,
      unexamined: 2,
      reason: "A full project scan is discovering 2 eligible project records."
    })
  }
  const result = await resolveSourceTarget({ view, index }, {
    tool: "edit_lines",
    args: { expected_hash: hash },
    kind: "write",
    operation: "edit"
  })
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.detail.code, "hash_unproven")
})

test("database coverage resolves a unique hash in a 786-file project despite unrelated dirty activity", async () => 
{
  const files: Record<string, string> = {}
  for (let index = 0; index < 786; index++) files[`file-${index}.ts`] = index === 321 ? "unique-content\n" : `different-${index}\n`
  const { view } = fixture(files)
  const hash = await fingerprintContent("unique-content\n")
  let sqlLookups = 0
  let filesystemEnumerations = 0
  let contentReads = 0
  const originalFiles = view.files.bind(view)
  view.files = async () => 
{
    filesystemEnumerations++
    return originalFiles()
  }
  const originalText = view.text.bind(view)
  view.text = async (file: string) => 
{
    contentReads++
    return originalText(file)
  }
  const index: FingerprintCandidates = {
    candidatesFor: async () => 
{
      sqlLookups++
      return [path.join(view.root, "file-321.ts")]
    },
    coverage: async () => ({
      complete: true,
      fresh: true,
      eligibleRecords: 786,
      excludedRecords: 0
    })
  }
  const started = Date.now()
  const result = await resolveSourceTarget({ view, index }, {
    tool: "edit_lines",
    args: { expected_hash: hash },
    kind: "write",
    operation: "edit"
  })
  assert.equal(result.ok, true)
  if (result.ok) assert.equal(result.path, "file-321.ts")
  assert.equal(sqlLookups, 1)
  assert.equal(filesystemEnumerations, 0)
  assert.equal(contentReads, 2, "candidate verification and final target verification are the only content reads")
  assert.ok(Date.now() - started < 2000)
})

test("real unified SQLite lookup resolves a 786-file project without filesystem enumeration", async () => 
{
  const { root, view } = fixture({})
  const databasePath = path.join(root, "project.sqlite")
  const database = new BetterSqlite(databasePath)
  database.exec(`
    CREATE TABLE documents (
      uri TEXT PRIMARY KEY,
      workspace_uri TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      hash_algorithm TEXT NOT NULL,
      text TEXT NOT NULL,
      skip_reason TEXT,
      error TEXT
    );
    CREATE INDEX documents_fingerprint ON documents(fingerprint);
  `)
  const targetHash = await fingerprintContent("target-786\n")
  let sqlLookupMs = 0
  const insert = database.prepare("INSERT INTO documents(uri,workspace_uri,relative_path,fingerprint,hash_algorithm,text,skip_reason,error) VALUES(?,?,?,?,?,?,NULL,NULL)")
  for (let index = 0; index < 786; index++) 
{
    const name = `file-${index}.ts`
    const content = index === 500 ? "target-786\n" : `body-${index}\n`
    fs.writeFileSync(path.join(root, name), content)
    insert.run(`file://${path.join(root, name)}`, `file://${root}`, name, index === 500 ? targetHash : await fingerprintContent(content), "xxh64", content)
  }
  const index: FingerprintCandidates = {
    candidatesFor: async (fingerprint) => 
{
      const sqlStart = Date.now()
      const rows = database.prepare("SELECT relative_path FROM documents WHERE fingerprint=? AND skip_reason IS NULL AND error IS NULL").all(fingerprint) as Array<{ relative_path: string }>
      sqlLookupMs = Date.now() - sqlStart
      return rows.map((row) => path.join(root, row.relative_path))
    },
    coverage: async () => 
{
      const eligible = database.prepare("SELECT COUNT(*) AS count FROM documents WHERE skip_reason IS NULL AND error IS NULL").get() as { count: number }
      return {
        complete: true,
        fresh: true,
        eligibleRecords: eligible.count,
        excludedRecords: 0,
        reason: undefined
      }
    }
  }
  let enumerations = 0
  let contentReads = 0
  const originalFiles = view.files.bind(view)
  view.files = async () => 
{
    enumerations++
    return originalFiles()
  }
  const originalText = view.text.bind(view)
  view.text = async (file: string) => 
{
    contentReads++
    return originalText(file)
  }
  const result = await resolveSourceTarget({ view, index }, {
    tool: "edit_lines",
    args: { expected_hash: targetHash },
    kind: "write",
    operation: "edit"
  })
  const resolutionMs = result.ok ? result.cost.ms : 0
  assert.equal(result.ok, true)
  if (result.ok) assert.equal(result.path, "file-500.ts")
  assert.equal(enumerations, 0)
  console.log("[hash-resolution-measurement] " + JSON.stringify({
    indexedFiles: 786,
    sqlLookupLatencyMs: sqlLookupMs,
    filesystemEnumerations: enumerations,
    actualContentReads: contentReads,
    totalResolutionMs: resolutionMs
  }))
  database.close()
})

test("created deleted renamed and stale records reconcile before hash uniqueness", async () => 
{
  const hash = await fingerprintContent("lifecycle-content\n")

  const createdFixture = fixture({ "created.ts": "lifecycle-content\n" })
  const created = await resolveSourceTarget({
    view: createdFixture.view,
    index: {
      candidatesFor: async () => [path.join(createdFixture.view.root, "created.ts")],
      coverage: async () => ({ complete: true, fresh: true, eligibleRecords: 1, excludedRecords: 0 })
    }
  }, { tool: "edit_lines", args: { expected_hash: hash }, kind: "write", operation: "edit" })
  assert.equal(created.ok, true)
  if (created.ok) assert.equal(created.path, "created.ts")

  const deletedFixture = fixture({ "deleted.ts": "other-content\n" })
  const deletedPath = path.join(deletedFixture.view.root, "deleted.ts")
  const deleted = await resolveSourceTarget({
    view: deletedFixture.view,
    index: {
      candidatesFor: async () => [deletedPath],
      coverage: async () => ({
        complete: false,
        fresh: false,
        unknownPaths: [deletedPath],
        unexamined: 0,
        reason: "1 deleted project record needs reconciliation."
      })
    }
  }, { tool: "edit_lines", args: { expected_hash: hash }, kind: "write", operation: "edit" })
  assert.equal(deleted.ok, false)
  if (!deleted.ok) assert.equal(deleted.detail.code, "hash_not_found")

  const renamedFixture = fixture({ "renamed.ts": "lifecycle-content\n" })
  const renamed = await resolveSourceTarget({
    view: renamedFixture.view,
    index: {
      candidatesFor: async () => [path.join(renamedFixture.view.root, "renamed.ts")],
      coverage: async () => ({
        complete: false,
        fresh: false,
        unknownPaths: [path.join(renamedFixture.view.root, "old-name.ts"), path.join(renamedFixture.view.root, "renamed.ts")],
        unexamined: 0,
        reason: "A rename changed 2 affected project records."
      })
    }
  }, { tool: "edit_lines", args: { expected_hash: hash }, kind: "write", operation: "edit" })
  assert.equal(renamed.ok, true)
  if (renamed.ok) assert.equal(renamed.path, "renamed.ts")

  const staleFixture = fixture({ "stale.ts": "different-live-content\n" })
  const stale = await resolveSourceTarget({
    view: staleFixture.view,
    index: {
      candidatesFor: async () => [path.join(staleFixture.view.root, "stale.ts")],
      coverage: async () => ({ complete: true, fresh: true, eligibleRecords: 1, excludedRecords: 0 })
    }
  }, { tool: "edit_lines", args: { expected_hash: hash }, kind: "write", operation: "edit" })
  assert.equal(stale.ok, false)
  if (!stale.ok) assert.equal(stale.detail.code, "hash_not_found")
})

test("unsaved open content supersedes stale persisted fingerprint candidates", async () => 
{
  const { view } = fixture({ "a.ts": "persisted-a\n", "b.ts": "persisted-b\n" })
  const unsaved = "live-unique\n"
  const hash = await fingerprintContent(unsaved)
  const index: FingerprintCandidates = {
    candidatesFor: async () => [],
    coverage: async () => ({
      complete: false,
      fresh: false,
      unknownPaths: [path.join(view.root, "a.ts")],
      unexamined: 0,
      reason: "1 dirty project record needs live reconciliation."
    })
  }
  const originalText = view.text.bind(view)
  view.text = async (file: string) => file === path.join(view.root, "a.ts") ? unsaved : originalText(file)
  const result = await resolveSourceTarget({
    view,
    index,
    openFiles: async () => [path.join(view.root, "a.ts")]
  }, {
    tool: "edit_lines",
    args: { expected_hash: hash },
    kind: "write",
    operation: "edit"
  })
  assert.equal(result.ok, true)
  if (result.ok) assert.equal(result.path, "a.ts")
})

test("legacy bare SHA-256 fingerprints normalize correctly regardless of the configured algorithm", () => 
{
  setContentHashAlgorithmProvider(() => "xxh64")
  assert.equal(normalizeFingerprint("a".repeat(64)), `sha256:${"a".repeat(64)}`)
  assert.equal(normalizeFingerprint("b".repeat(16)), "xxh64:" + "b".repeat(16))
  assert.equal(normalizeFingerprint("c".repeat(32)), "xxh3_128:" + "c".repeat(32))
  assert.equal(normalizeFingerprint("d".repeat(63)), undefined)
})
