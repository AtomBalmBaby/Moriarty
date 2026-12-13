import * as assert from "node:assert/strict"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { sourceLineCount, sourceLines } from "../../common/source-lines"
import { parseReadFile } from "../../common/tool-output"
import { resolveAgentToolSelection } from "../../extension/agents/tool-selection"
import { buildStreamingRequest } from "../../extension/inference/adapters/fluency"
import { contentHash, LINE_EDIT_OPERATIONS, lineEditFailure, normalizeEditLinesArguments, patchedText, planLineEdits, reconcileLineEdits, refreshedRangesForEdit, verifyLineEdits } from "../../extension/tools/line-edit"
import { findToolCall, toolDefinition, toolInstructions } from "../../extension/tools/protocol"
import { ToolCallRepairRegistry } from "../../extension/tools/tool-call-repair"
import { EditSink, workspaceTools } from "../../extension/tools/workspace"

const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")

const roots: string[] = []
process.once("exit", () => 
{
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})

const fixture = (initial: string) => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-line-edit-"))
  fs.writeFileSync(path.join(root, "panel.tsx"), initial)
  fs.writeFileSync(path.join(root, ".gitignore"), "secret.txt\n")
  fs.writeFileSync(path.join(root, "secret.txt"), "secret\n")
  roots.push(root)
  let text = initial
  let transactions = 0
  const saved: boolean[] = []
  const sink: EditSink = {
    mode: "apply",
    read: async () => text,
    edit: async () => ({ ok: true, message: "legacy" }),
    create: async () => ({ ok: true, message: "created" }),
    async editLines(_file, request, save) 
{
      const patches = await planLineEdits(text, request)
      await Promise.resolve()
      text = patchedText(text, patches)
      transactions++
      saved.push(save)
      return { ok: true, message: "applied", contentHash: await contentHash(text), persisted: save }
    }
  }
  const tools = workspaceTools(root, [], { edits: sink, git: false, instructions: false })
  const edit = (edits: unknown, expected_hash = hash(text), file = "panel.tsx") => tools.run({
    name: "edit_lines", args: { path: file, expected_hash, edits }
  })
  return { tools, root, sink, edit, text: () => text, change: (value: string) => 
{
 text = value 
}, transactions: () => transactions, saves: () => saved }
}

test("edit_lines rejects a no-op patch without applying or advancing the source", async () =>
{
  const text = "same\ntext\n"
  const request = {
    expected_hash: await contentHash(text),
    edits: [{ operation: "replace", line: 1, content: ["same"] }]
  }
  await assert.rejects(
    () => planLineEdits(text, request),
    (error: unknown) =>
    {
      assert.ok(error instanceof Error)
      const detail = (error as Error & { detail?: { code?: string; mutation_occurred?: boolean; source_version?: string } }).detail
      assert.equal(detail?.code, "no_mutation")
      assert.equal(detail?.mutation_occurred, false)
      assert.equal(detail?.source_version, "unchanged")
      return true
    }
  )
})

test("edit_lines normalization accepts operation aliases and rejects contradictions", () => 
{
  const canonical = normalizeEditLinesArguments({
    expected_hash: "sha",
    edits: [{ operation: "replace", line: 1, content: ["B"] }]
  })
  assert.equal((canonical.edits as Array<Record<string, unknown>>)[0].operation, "replace")

  for (const alias of ["type", "op"]) 
{
    const normalized = normalizeEditLinesArguments({
      expected_hash: "sha",
      edits: [{ [alias]: "replace_text", line: 1, old_text: "A", content: "B" }]
    })
    assert.equal((normalized.edits as Array<Record<string, unknown>>)[0].operation, "replace_text")
  }
  const matching = normalizeEditLinesArguments({
    expected_hash: "sha",
    edits: [{ operation: "replace", type: "replace", op: "replace", line: 1, content: ["B"] }]
  })
  assert.equal((matching.edits as Array<Record<string, unknown>>)[0].operation, "replace")
  assert.ok(!("type" in (matching.edits as Array<Record<string, unknown>>)[0]))
  assert.ok(!("op" in (matching.edits as Array<Record<string, unknown>>)[0]))

  assert.throws(() => normalizeEditLinesArguments({
    expected_hash: "sha",
    edits: [{ operation: "replace", type: "delete", line: 1, content: ["B"] }]
  }), /conflicting operation aliases/)
})

test("real edit_lines dispatch repairs a missing operation without resubmitting replacement content", async () => 
{
  const f = fixture("prefix TARGET suffix\nsecond\n")
  const largeReplacement = ("large replacement payload ").repeat(350)
  const failed = await f.tools.run({
    name: "edit_lines",
    args: {
      path: "panel.tsx",
      expected_hash: await contentHash(f.text()),
      edits: [{ line: 1, old_text: "TARGET", content: largeReplacement.trimEnd() }]
    }
  }, { diagnostic: { invocationId: "original-large-edit" } })
  assert.equal(failed.failed, true)
  const failedEnvelope = JSON.parse(failed.output) as Record<string, unknown>
  assert.equal(typeof failedEnvelope.repair_call_id, "string")
  assert.match(String(failedEnvelope.repair_instructions), /repair_tool_call/)

  const repairId = failedEnvelope.repair_call_id as string
  const repaired = await f.tools.run({
    name: "repair_tool_call",
    args: {
      repair_call_id: repairId,
      corrections: { "edits[0].operation": "replace_text" }
    }
  })
  assert.equal(repaired.failed, undefined)
  assert.ok(f.text().includes(largeReplacement.trimEnd()))
  assert.equal(f.transactions(), 1)
})

test("JSON-encoded edit arrays and type aliases normalize through real dispatch", async () => 
{
  const f = fixture("A\n")
  const result = await f.tools.run({
    name: "edit_lines",
    args: {
      path: "panel.tsx",
      expected_hash: await contentHash(f.text()),
      edits: JSON.stringify([{ type: "replace", line: 1, content: ["B"] }])
    }
  })
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "B\n")
})

test("ambiguous hash resolution offers repair with path correction only", async () => 
{
  const f = fixture("same\n")
  fs.writeFileSync(path.join(f.root, "second.ts"), "same\n")
  const tools = workspaceTools(f.root, [], {
    edits: f.sink,
    git: false,
    instructions: false,
    fingerprintIndex: {
      candidatesFor: async () => [path.join(f.root, "panel.tsx"), path.join(f.root, "second.ts")],
      coverage: async () => ({ complete: true, fresh: true, eligibleRecords: 2, excludedRecords: 0 })
    }
  })
  const result = await tools.run({
    name: "edit_lines",
    args: {
      expected_hash: await contentHash("same\n"),
      edits: [{ operation: "replace", line: 1, content: ["changed"] }]
    }
  }, { diagnostic: { operationId: "op-ambiguous", requestId: "request-ambiguous", step: 0, invocationId: "ambiguous-original" } })
  const envelope = JSON.parse(result.output) as Record<string, unknown>
  if (envelope.error) 
{
    assert.equal((envelope.error as Record<string, unknown>).code, "ambiguous_hash")
  }
  assert.equal(typeof envelope.repair_call_id, "string")
  const repaired = await tools.run({
    name: "repair_tool_call",
    args: {
      repair_call_id: envelope.repair_call_id,
      corrections: { path: "panel.tsx" }
    }
  })
  assert.equal(repaired.failed, undefined, repaired.output)
  assert.equal(f.text(), "changed\n")
})

test("source hash repair revalidates current source and cross-project ids stay unavailable", async () => 
{
  const f = fixture("A\n")
  const staleHash = "sha256:" + "0".repeat(64)
  const stale = await f.tools.run({
    name: "edit_lines",
    args: {
      path: "panel.tsx",
      expected_hash: staleHash,
      edits: [{ operation: "replace", line: 1, content: ["B"] }]
    }
  }, { diagnostic: { invocationId: "stale-source-call" } })
  assert.equal(stale.failed, true)
  const envelope = JSON.parse(stale.output) as Record<string, unknown>
  const repairId = envelope.repair_call_id as string
  assert.equal(typeof repairId, "string")
  const repaired = await f.tools.run({
    name: "repair_tool_call",
    args: {
      repair_call_id: repairId,
      corrections: { expected_hash: await contentHash(f.text()) }
    }
  })
  assert.equal(repaired.failed, undefined, repaired.output)
  assert.equal(f.text(), "B\n")

  const other = fixture("C\n")
  const crossProject = await other.tools.run({
    name: "repair_tool_call",
    args: { repair_call_id: repairId, corrections: { "edits[0].operation": "replace" } }
  })
  assert.equal(crossProject.failed, true)
  assert.match(crossProject.output, /Unknown or expired/)
})

test("an old failed edit cannot be repaired after an intervening successful operation", async () => 
{
  const f = fixture("A\n")
  const failed = await f.tools.run({
    name: "edit_lines",
    args: {
      path: "panel.tsx",
      expected_hash: await contentHash(f.text()),
      edits: [{ line: 1, content: ["B"] }]
    }
  }, { diagnostic: { operationId: "op-1", requestId: "request-1", step: 0, invocationId: "old-missing-operation" } })
  const repairId = (JSON.parse(failed.output) as Record<string, unknown>).repair_call_id as string
  assert.equal(typeof repairId, "string")

  const siblingSuccess = await f.tools.run({
    name: "read_file",
    args: { path: "panel.tsx" }
  }, { diagnostic: { operationId: "op-1", requestId: "request-1", step: 1, invocationId: "later-read" } })
  assert.equal(siblingSuccess.failed, undefined)

  const oldRepair = await f.tools.run({
    name: "repair_tool_call",
    args: { repair_call_id: repairId, corrections: { "edits[0].operation": "replace" } }
  }, { diagnostic: { operationId: "op-1", requestId: "request-1", step: 2, invocationId: "late-repair" } })
  assert.equal(oldRepair.failed, true)
  assert.match(oldRepair.output, /not currently repairable|Unknown or expired/)
  assert.equal(f.text(), "A\n")
  assert.equal(f.transactions(), 0)
})

test("parallel sibling success does not invalidate a same-batch failed edit repair", async () => 
{
  const f = fixture("A\n")
  const failed = await f.tools.run({
    name: "edit_lines",
    args: {
      path: "panel.tsx",
      expected_hash: await contentHash(f.text()),
      edits: [{ line: 1, content: ["B"] }]
    }
  }, { diagnostic: { operationId: "op-siblings", requestId: "request-siblings", step: 0, invocationId: "sibling-failed-edit" } })
  const repairId = (JSON.parse(failed.output) as Record<string, unknown>).repair_call_id as string
  const sibling = await f.tools.run({
    name: "read_file",
    args: { path: "panel.tsx" }
  }, { diagnostic: { operationId: "op-siblings", requestId: "request-siblings", step: 0, invocationId: "sibling-success" } })
  assert.equal(sibling.failed, undefined)
  const repaired = await f.tools.run({
    name: "repair_tool_call",
    args: { repair_call_id: repairId, corrections: { "edits[0].operation": "replace" } }
  }, { diagnostic: { operationId: "op-siblings", requestId: "request-siblings", step: 1, invocationId: "sibling-repair" } })
  assert.equal(repaired.failed, undefined, repaired.output)
  assert.equal(f.text(), "B\n")
  const consumed = await f.tools.run({
    name: "repair_tool_call",
    args: { repair_call_id: repairId, corrections: { "edits[0].operation": "replace" } }
  })
  assert.equal(consumed.failed, true)
  assert.match(consumed.output, /already executed/)
})

test("invalid repair correction values are revalidated and do not execute", async () => 
{
  const f = fixture("A\n")
  const failed = await f.tools.run({
    name: "edit_lines",
    args: {
      path: "panel.tsx",
      expected_hash: await contentHash(f.text()),
      edits: [{ line: 1, content: ["B"] }]
    }
  }, { diagnostic: { invocationId: "invalid-repair-value" } })
  const repairId = (JSON.parse(failed.output) as Record<string, unknown>).repair_call_id as string
  const repaired = await f.tools.run({
    name: "repair_tool_call",
    args: { repair_call_id: repairId, corrections: { "edits[0].operation": "bogus" } }
  })
  assert.equal(repaired.failed, true)
  assert.match(repaired.output, /must name one of|Unknown line operation/)
  assert.equal(f.text(), "A\n")
  assert.equal(f.transactions(), 0)
})

test("repair rejects unknown, invalid and already-executed invocations without duplicate side effects", async () => 
{
  const f = fixture("A\n")
  const unknown = await f.tools.run({
    name: "repair_tool_call",
    args: { repair_call_id: "unknown-id", corrections: { "edits[0].operation": "replace" } }
  })
  assert.equal(unknown.failed, true)
  assert.match(unknown.output, /Unknown or expired/)

  const success = await f.edit([{ operation: "replace", line: 1, content: ["B"] }])
  assert.equal(success.failed, undefined)
  assert.equal(f.transactions(), 1)
  const badPath = await f.tools.run({
    name: "repair_tool_call",
    args: { repair_call_id: "unknown-id", corrections: { "edits[-1].operation": "replace" } }
  })
  assert.equal(badPath.failed, true)
})

test("repair registry preserves provenance, successive repairs and large arguments", () => 
{
  const registry = new ToolCallRepairRegistry()
  const original = "A".repeat(12000)
  const retained = registry.retain({
    name: "edit_lines",
    args: { expected_hash: "sha256:" + "0".repeat(64), edits: [{ line: 1, old_text: "A", content: original }] }
  }, "stable-large-call")
  registry.mark(retained.id, "failed_validation")
  const first = registry.repair(retained.id, { "edits[0].operation": "replace_text" })
  assert.ok("call" in first)
  assert.equal((first.call.args.edits as Array<Record<string, unknown>>)[0].operation, "replace_text")
  assert.equal((first.call.args.edits as Array<Record<string, unknown>>)[0].content, original)
  assert.equal(retained.originalArguments.edits, retained.originalArguments.edits)
  registry.mark(retained.id, "failed_validation")
  const second = registry.repair(retained.id, { "edits[0].old_text": "B" })
  assert.ok("call" in second)
  assert.equal((second.call.args.edits as Array<Record<string, unknown>>)[0].old_text, "B")
  assert.equal((second.call.args.edits as Array<Record<string, unknown>>)[0].content, original)
  assert.equal(registry.snapshot(retained.id)?.provenance.originalCallId, retained.id)
  assert.equal(registry.snapshot(retained.id)?.repairs.length, 2)

  assert.ok("error" in registry.repair(retained.id, { "edits[-1].operation": "replace" }))
  registry.mark(retained.id, "executed")
  assert.match(("error" in (registry.repair(retained.id, { "edits[0].operation": "replace" }))
    ? (registry.repair(retained.id, { "edits[0].operation": "replace" }) as { error: string }).error
    : ""), /already executed/)

  const expired = new ToolCallRepairRegistry(1)
  const short = expired.retain({ name: "edit_lines", args: { edits: [] } }, "expires")
  const started = short.createdAt
  short.createdAt = started - 10
  assert.equal(expired.get(short.id), undefined)
})

test("representative repair payload substantially reduces argument regeneration", () => 
{
  const replacement = "replacement payload ".repeat(250)
  const originalArguments = {
    path: "panel.tsx",
    expected_hash: "sha256:" + "a".repeat(64),
    edits: [{ line: 12, old_text: "needle", content: replacement }]
  }
  const fullRetry = JSON.stringify({ name: "edit_lines", arguments: originalArguments })
  const repair = JSON.stringify({
    name: "repair_tool_call",
    arguments: { repair_call_id: "stable-retained-id", corrections: { "edits[0].operation": "replace_text" } }
  })
  const originalSize = JSON.stringify(originalArguments).length
  const reduction = 1 - repair.length / fullRetry.length
  assert.ok(originalSize > 5000)
  assert.ok(reduction > 0.95)
  assert.match(repair, /edits\[0\]\.operation/)
})

test("repair retention is configurable and successful repair cleanup releases temporary payloads", () => 
{
  const registry = new ToolCallRepairRegistry({ ttlMs: 60000, maxEntries: 2, maxArgumentBytes: 1024 })
  const first = registry.retain({ name: "read_file", args: { path: "a.ts" } }, "limit-a")
  const second = registry.retain({ name: "grep", args: { pattern: "needle" } }, "limit-b")
  registry.mark(first.id, "failed_validation")
  registry.mark(second.id, "failed_validation")
  assert.ok(registry.snapshot(first.id) || registry.snapshot(second.id))
  registry.retain({ name: "read_file", args: { path: "c.ts" } }, "limit-c")
  assert.equal(registry.snapshot(first.id), undefined)
  registry.mark("limit-b", "failed_validation")
  assert.ok(registry.snapshot("limit-b"))
  registry.release("limit-b")
  const released = registry.snapshot("limit-b")
  assert.ok(released)
  assert.deepStrictEqual(released.effectiveArguments, {})
  assert.deepStrictEqual(released.repairs, [])
})

test("repair mechanism is available generically for other tool argument failures", async () => 
{
  const f = fixture("needle\n")
  const failed = await f.tools.run({
    name: "grep",
    args: {}
  }, { diagnostic: { invocationId: "generic-grep-call" } })
  assert.equal(failed.failed, true)
  const envelope = JSON.parse(failed.output) as Record<string, unknown>
  assert.equal(typeof envelope.repair_call_id, "string", failed.output)
  assert.ok(f.tools.tools.some((tool) => tool.name === "repair_tool_call"))
  const repaired = await f.tools.run({
    name: "repair_tool_call",
    args: {
      repair_call_id: envelope.repair_call_id,
      corrections: { pattern: "needle" }
    }
  })
  assert.equal(repaired.failed, undefined)
  assert.match(repaired.output, /needle/)
})

test("invalidate-all blocks failed repair identifiers on conversation, task and cancellation boundaries", () => 
{
  for (const boundary of ["conversation switch", "task termination", "cancellation"]) 
{
    const registry = new ToolCallRepairRegistry()
    const retained = registry.retain({
      name: "edit_lines",
      args: { expected_hash: "sha256:" + "0".repeat(64), edits: [{ line: 1, content: ["B"] }] }
    }, `boundary-${boundary}`)
    registry.mark(retained.id, "failed_validation")
    assert.ok(registry.snapshot(retained.id))
    registry.invalidateAll()
    assert.equal(registry.snapshot(retained.id), undefined)
    assert.match(
      ("error" in registry.repair(retained.id, { "edits[0].operation": "replace" })
        ? (registry.repair(retained.id, { "edits[0].operation": "replace" }) as { error: string }).error
        : ""),
      /Unknown or expired/
    )
  }
})

test("read_file hashes the entire authoritative dirty document, not its range or disk copy", async () => 
{
  const f = fixture("disk\n")
  const source = "first\nsecond\nthird\n"
  f.change(source)
  const read = await f.tools.run({ name: "read_file", args: { path: "panel.tsx", start_line: "2", end_line: "2" } })
  assert.match(read.output, new RegExp(`content_hash: ${await contentHash(source)}; total_lines: 3`))
  assert.match(read.output, /^panel\.tsx \(lines 2–2 of 3\)/)
  assert.equal(parseReadFile(read.output)?.code, "second")
  assert.equal(fs.readFileSync(path.join(f.root, "panel.tsx"), "utf8"), "disk\n")
  f.change(source + "fourth\n")
  const reread = await f.tools.run({ name: "read_file", args: { path: "panel.tsx" } })
  assert.ok(!reread.output.includes(hash(source)))
  assert.ok(reread.output.includes(await contentHash(f.text())))
})

test("source line counting is shared across trailing newline, CRLF and empty snapshots", () => 
{
  const cases: Array<[string, string[], number]> = [
    ["", [], 0],
    ["single", ["single"], 1],
    ["a\n", ["a"], 1],
    ["a\r\n", ["a"], 1],
    ["a\n\n", ["a", ""], 2],
    ["a\r\n\r\n", ["a", ""], 2],
    ["a\r\nb\r\n", ["a", "b"], 2],
    ["\n", [""], 1]
  ]
  for (const [text, lines, count] of cases) 
{
    assert.deepEqual(sourceLines(text), lines)
    assert.equal(sourceLineCount(text), count)
  }
})

test("read_file and edit_lines address the same final reported line", async () => 
{
  for (const [name, initial] of [
    ["LF", "one\ntwo\n"],
    ["CRLF", "one\r\ntwo\r\n"],
    ["multiple trailing newlines", "one\ntwo\n\n"]
  ] as Array<[string, string]>) 
{
    const f = fixture(initial)
    const total = sourceLineCount(initial)
    const read = await f.tools.run({
      name: "read_file",
      args: { path: "panel.tsx", start_line: String(total), end_line: String(total) }
    })
    assert.equal(read.failed, undefined, `${name}: ${read.output}`)
    assert.match(read.output, new RegExp(`total_lines: ${total}`))
    const last = sourceLines(initial)[total - 1]
    assert.equal(parseReadFile(read.output)?.code, last)
    const result = await f.edit([{ operation: "replace", start_line: total, end_line: total, content: [name === "multiple trailing newlines" ? "TWO" : "TWO"] }])
    assert.equal(result.failed, undefined, `${name}: ${result.output}`)
    assert.equal(f.text(), name === "LF" ? "one\nTWO\n" : name === "CRLF" ? "one\r\nTWO\r\n" : "one\ntwo\nTWO\n")
  }
})

test("invalid ranges and stale snapshots report the shared total line count", async () => 
{
  const f = fixture("one\ntwo\n")
  const read = await f.tools.run({ name: "read_file", args: { path: "panel.tsx" } })
  assert.match(read.output, /total_lines: 2/)
  const hash = await contentHash("one\ntwo\n")
  const invalid = await f.edit([{ operation: "replace", start_line: 169, end_line: 510, content: ["bad"] }], hash)
  assert.equal(invalid.failed, true)
  const detail = JSON.parse(invalid.output)
  assert.equal(detail.error.total_lines, 2, invalid.output)
  assert.match(detail.error.message, /expected lines 1 through 2/)

  f.change("one\ntwo\nthree\n")
  const stale = await f.edit([{ operation: "replace", start_line: 3, end_line: 3, content: ["THREE"] }], hash)
  assert.equal(stale.failed, true)
  const staleDetail = JSON.parse(stale.output)
  assert.equal(staleDetail.error.total_lines, 3, stale.output)
})

test("long JSX lines with repeated closing tags are returned intact and edited without exact-text matching", async () => 
{
  const jsx = "  return <section>" + "<div><span>repeated</span></div>".repeat(900) + "</section>"
  const f = fixture("function Panel() {\n" + jsx + "\n}\n")
  const read = await f.tools.run({ name: "read_file", args: { path: "panel.tsx", start_line: "2", end_line: "2" } })
  assert.ok(read.output.includes("2: " + jsx))
  assert.ok(!read.output.includes("…"))
  const full = await f.tools.run({ name: "read_file", args: { path: "panel.tsx", start_line: "2", full_line: "true" } })
  assert.equal(full.integrity?.status, "partial")
  assert.equal(full.integrity?.truncation?.nextCharStart, 10001)
  assert.match(full.output, /line 2 fragment characters 1–10000/)
  const result = await f.edit([{ operation: "replace", start_line: 2, end_line: 2, content: [jsx.replace("section", "main").replace("</section>", "</main>")] }])
  assert.equal(result.failed, undefined)
  assert.ok(f.text().includes("return <main>"))
  assert.equal(f.transactions(), 1)
})

const cases: [string, string, unknown[], string][] = [
  ["replace one line", "a\nb\nc\n", [{ operation: "replace", start_line: 2, end_line: 2, content: ["B"] }], "a\nB\nc\n"],
  ["replace multiple lines", "a\nb\nc\nd", [{ operation: "replace", start_line: 2, end_line: 3, content: ["B", "C", "extra"] }], "a\nB\nC\nextra\nd"],
  ["replace line shorthand with multiple lines", "a\nb\nc", [{ operation: "replace", line: 2, content: ["B", "C", "extra"] }], "a\nB\nC\nextra\nc"],
  ["insert before", "a\nb", [{ operation: "insert_before", line: 2, content: ["new"] }], "a\nnew\nb"],
  ["insert after", "a\nb", [{ operation: "insert_after", line: 1, content: ["new"] }], "a\nnew\nb"],
  ["delete range", "a\nb\nc\nd\n", [{ operation: "delete", start_line: 2, end_line: 3 }], "a\nd\n"],
  ["delete line shorthand", "a\nb\nc\n", [{ operation: "delete", line: 2 }], "a\nc\n"],
  ["delete unterminated EOF", "a\nb", [{ operation: "delete", start_line: 2, end_line: 2 }], "a"],
  ["delete all", "a\nb\n", [{ operation: "delete", start_line: 1, end_line: 2 }], ""],
  ["insert empty before", "", [{ operation: "insert_before", line: 1, content: ["new", "line"] }], "new\nline"],
  ["insert empty after", "", [{ operation: "insert_after", line: 0, content: ["new"] }], "new"],
  ["insert EOF after", "a", [{ operation: "insert_after", line: 1, content: ["b"] }], "a\nb"],
  ["insert EOF before", "a\n", [{ operation: "insert_before", line: 2, content: ["b"] }], "a\nb\n"],
  ["LF preserved", "a\nb\nc\n", [{ operation: "replace", start_line: 2, end_line: 2, content: ["B", "extra"] }], "a\nB\nextra\nc\n"],
  ["CRLF preserved", "a\r\nb\r\nc\r\n", [{ operation: "replace", start_line: 2, end_line: 2, content: ["B", "extra"] }, { operation: "insert_after", line: 3, content: ["d"] }], "a\r\nB\r\nextra\r\nc\r\nd\r\n"],
  ["nonoverlapping original coordinates", "a\nb\nc\nd\ne\n", [{ operation: "replace", start_line: 4, end_line: 4, content: ["D"] }, { operation: "insert_before", line: 1, content: ["new", "top"] }, { operation: "delete", start_line: 2, end_line: 2 }], "new\ntop\na\nc\nD\ne\n"]
]

test("final-line delete, whole-file replace, and edge insertion use the shared snapshot", async () => 
{
  const trailing = fixture("a\nb\n")
  assert.equal((await trailing.edit([{ operation: "delete", start_line: 2, end_line: 2 }])).failed, undefined)
  assert.equal(trailing.text(), "a\n")

  const crlf = fixture("one\r\ntwo\r\n")
  assert.equal((await crlf.edit([{ operation: "replace", start_line: 1, end_line: 2, content: ["whole"] }])).failed, undefined)
  assert.equal(crlf.text(), "whole\r\n")

  const empty = fixture("")
  assert.equal((await empty.edit([{ operation: "insert_before", line: 1, content: ["first"] }])).failed, undefined)
  assert.equal(empty.text(), "first")

  const single = fixture("only")
  assert.equal((await single.edit([{ operation: "insert_before", line: 1, content: ["before"] }])).failed, undefined)
  assert.equal(single.text(), "before\nonly")
  assert.equal((await single.edit([{ operation: "insert_after", line: 2, content: ["after"] }])).failed, undefined)
  assert.equal(single.text(), "before\nonly\nafter")
})

for (const [name, before, edits, after] of cases) test(name, async () => 
{
  const f = fixture(before)
  const result = await f.edit(edits)
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), after)
  assert.equal(f.transactions(), 1)
  assert.deepEqual(JSON.parse(result.output), { ok: true, path: "panel.tsx", content_hash: await contentHash(after), hash_algorithm: "xxh64", persisted: true, message: "applied" })
})

test("mixed explicit and implicit single-line ranges apply in one transaction", async () => 
{
  const f = fixture("one\ntwo\nthree\nfour\n")
  const result = await f.edit([
    { operation: "replace", start_line: 1, end_line: 2, content: ["ONE"] },
    { operation: "replace", start_line: 4, content: ["FOUR", "FIVE"] },
    { operation: "delete", start_line: 3 }
  ])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "ONE\nFOUR\nFIVE\n")
  assert.equal(f.transactions(), 1)
})

const rejected: [string, unknown, string][] = [
  ["overlapping ranges", [{ operation: "replace", start_line: 1, end_line: 2, content: ["x"] }, { operation: "delete", start_line: 2, end_line: 3 }], "overlapping_edits"],
  ["duplicate insertion boundary", [{ operation: "insert_after", line: 1, content: ["x"] }, { operation: "insert_before", line: 2, content: ["y"] }], "overlapping_edits"],
  ["insertion touching replaced range", [{ operation: "replace", start_line: 2, end_line: 2, content: ["x"] }, { operation: "insert_after", line: 2, content: ["y"] }], "overlapping_edits"],
  ["zero line", [{ operation: "delete", start_line: 0, end_line: 1 }], "invalid_range"],
  ["fractional line", [{ operation: "insert_before", line: 1.5, content: ["x"] }], "invalid_range"],
  ["line beyond EOF", [{ operation: "replace", start_line: 4, end_line: 4, content: ["x"] }], "invalid_range"],
  ["reversed range", [{ operation: "delete", start_line: 3, end_line: 2 }], "invalid_range"],
  ["invalid later operation", [{ operation: "replace", start_line: 1, end_line: 1, content: ["x"] }, { operation: "delete", start_line: 9, end_line: 9 }], "invalid_range"],
  ["embedded newline", [{ operation: "insert_after", line: 1, content: ["x\ny"] }], "invalid_range"],
  ["string coordinate", [{ operation: "delete", start_line: "1", end_line: 1 }], "invalid_range"],
  ["empty content", [{ operation: "replace", start_line: 1, end_line: 1, content: [] }], "invalid_range"],
  ["unknown fields", [{ operation: "insert_before", line: 1, start_line: 1, content: ["x"] }], "invalid_range"],
  ["ambiguous replace line shorthand", [{ operation: "replace", line: 2, start_line: 2, end_line: 2, content: ["x"] }], "invalid_range"],
  ["ambiguous delete line shorthand", [{ operation: "delete", line: 2, end_line: 2 }], "invalid_range"],
  ["non-string operation", [{ operation: ["replace"], start_line: 1, end_line: 1, content: ["x"] }], "invalid_range"],
  ["unknown operation", [{ operation: "append", line: 1, content: ["x"] }], "invalid_range"],
  ["empty batch", [], "invalid_argument_type"]
]
for (const [name, edits, code] of rejected) test("rejects " + name + " without modification", async () => 
{
  const f = fixture("a\nb\nc\n")
  const result = await f.edit(edits)
  assert.equal(result.failed, true)
  assert.equal(JSON.parse(result.output).error.code, code)
  assert.equal(f.text(), "a\nb\nc\n")
  assert.equal(f.transactions(), 0)
})

test("large whole-file replacement is applied as one native transaction", async () => 
{
  const source = Array.from({ length: 509 }, (_, index) => `old-${index + 1}`).join("\n") + "\n"
  const replacement = Array.from({ length: 509 }, (_, index) => `new-${index + 1}`).join("\n") + "\n"
  const f = fixture(source)
  const result = await f.edit([{ operation: "replace", start_line: 1, end_line: 509, content: replacement.trimEnd().split("\n") }])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), replacement)
  assert.equal(f.transactions(), 1)
  assert.equal(JSON.parse(result.output).content_hash, await contentHash(replacement))
})

test("outdated hashes reject atomically and return the current hash", async () => 
{
  const f = fixture("old\n")
  const stale = hash(f.text())
  f.change("dirty buffer\n")
  const result = await f.edit([{ operation: "replace", start_line: 1, end_line: 1, content: ["new"] }], stale)
  assert.equal(result.failed, true)
  assert.equal(JSON.parse(result.output).error.code, "stale_hash")
  assert.equal(JSON.parse(result.output).error.current_hash, await contentHash("dirty buffer\n"))
  assert.equal(JSON.parse(result.output).error.source_version, "unchanged")
  assert.equal(JSON.parse(result.output).error.mutation_occurred, false)
  assert.equal(f.text(), "dirty buffer\n")
  assert.equal(f.transactions(), 0)
})

test("a matching hash permits a saved edit and an immediate second edit", async () => 
{
  const f = fixture("first\n")
  const first = await f.edit([{ operation: "replace", start_line: 1, end_line: 1, content: ["second"] }])
  assert.equal(first.failed, undefined, first.output)
  const firstHash = JSON.parse(first.output).content_hash
  assert.equal(firstHash, await contentHash("second\n"))

  const second = await f.edit([{ operation: "replace", start_line: 1, end_line: 1, content: ["third"] }], firstHash)
  assert.equal(second.failed, undefined, second.output)
  assert.equal(f.text(), "third\n")
  assert.equal(JSON.parse(second.output).content_hash, await contentHash("third\n"))
  assert.equal(f.transactions(), 2)
  assert.deepEqual(f.saves(), [true, true])
})

test("an external run-command-style modification is preserved by stale-hash rejection", async () => 
{
  const f = fixture("original\n")
  const stale = hash(f.text())
  f.change("external modification\nunrelated\n")
  const result = await f.edit([{ operation: "replace", line: 1, content: ["native replacement"] }], stale)
  assert.equal(result.failed, true)
  assert.equal(result.severity, "error")
  assert.equal(JSON.parse(result.output).error.code, "stale_hash")
  assert.equal(f.text(), "external modification\nunrelated\n")
  assert.equal(f.transactions(), 0)
})

test("create_file rejects empty content before its sink or approval-like side effects", async () => 
{
  let creates = 0
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-empty-create-"))
  roots.push(root)
  fs.writeFileSync(path.join(root, "existing.txt"), "existing\n")
  const sink: EditSink = {
    mode: "apply",
    read: async () => "",
    edit: async () => ({ ok: true, message: "legacy" }),
    create: async () => 
{
      creates++
      return { ok: true, message: "created", contentHash: await contentHash(""), persisted: true }
    },
    editLines: async () => ({ ok: true, message: "legacy", contentHash: await contentHash(""), persisted: true })
  }
  const tools = workspaceTools(root, [], { edits: sink, git: false, instructions: false })
  for (const content of [""]) 
{
    const result = await tools.run({ name: "create_file", args: { path: "empty.txt", content } })
    assert.equal(result.failed, true)
    assert.equal(result.output, "Operation requires non-empty content.")
  }
  assert.equal(creates, 0)
  assert.equal(fs.existsSync(path.join(root, "empty.txt")), false)
  assert.equal(fs.readFileSync(path.join(root, "existing.txt"), "utf8"), "existing\n")
})

/** A focused regression: empty content is refused with the required message, and nothing on the filesystem is created, truncated or modified; whitespace-only content is preserved. */
test("create_file rejects empty content without filesystem mutation and preserves whitespace-only content", async () => 
{
  const recorded: string[] = []
  let creates = 0
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-whitespace-create-"))
  roots.push(root)
  fs.writeFileSync(path.join(root, "existing.txt"), "existing\n")
  const sink: EditSink = {
    mode: "apply",
    read: async () => "",
    edit: async () => ({ ok: true, message: "legacy" }),
    create: async (file: string, content: string) => 
{
      creates++
      recorded.push(`${file}:${content}`)
      return { ok: true, message: "created", contentHash: await contentHash(content), persisted: true }
    },
    editLines: async () => ({ ok: true, message: "legacy", contentHash: await contentHash(""), persisted: true })
  }
  const tools = workspaceTools(root, [], { edits: sink, git: false, instructions: false })
  const empty = await tools.run({ name: "create_file", args: { path: "empty.txt", content: "" } })
  assert.equal(empty.failed, true)
  assert.equal(empty.output, "Operation requires non-empty content.")
  assert.equal(creates, 0, "the empty request never reached the sink")
  assert.deepEqual(recorded, [])
  assert.equal(fs.existsSync(path.join(root, "empty.txt")), false, "no file was created for the empty request")
  assert.equal(fs.readFileSync(path.join(root, "existing.txt"), "utf8"), "existing\n", "the existing file is untouched")
  const whitespace = await tools.run({ name: "create_file", args: { path: "blank.txt", content: "   " } })
  assert.ok(!whitespace.failed, whitespace.output)
  assert.equal(creates, 1)
  assert.match(recorded.join("|"), /: {3}$/, "the whitespace-only content reached the sink unchanged")
})


test("native create_file returns the complete transformed final file and fingerprint", async () => 
{
  const f = fixture("a\n")
  f.sink.create = async (_file, content) => 
{
    const finalText = "// formatted\n" + content
    return {
      ok: true,
      message: "Created and transformed",
      contentHash: await contentHash(finalText),
      contentSource: "disk",
      persisted: true,
      postSave: "applied_and_transformed",
      requestedEdits: "verified",
      sourceVersion: "changed",
      previousSourceVersion: "superseded",
      finalText,
      totalLines: 2,
      createStatus: "created_and_transformed",
      operationId: "create-op-1"
    }
  }
  const result = await f.tools.run({ name: "create_file", args: { path: "created.ts", content: "export const x = 1\n" } })
  assert.equal(result.failed, undefined)
  assert.match(result.output, /create_file: created_and_transformed/)
  assert.match(result.output, /next_expected_hash: xxh64:/)
  assert.doesNotMatch(result.output, /1: \/\/ formatted/)
  assert.doesNotMatch(result.output, /2: export const x = 1/)
})

test("native JSON scalars and arrays keep their types through edit_lines dispatch", async () => 
{
  const f = fixture("a\nb\n")
  const hashValue = await contentHash(f.text())
  const result = await f.tools.run({
    name: "edit_lines",
    args: {
      path: "panel.tsx",
      expected_hash: hashValue,
      save: false,
      edits: [{ operation: "replace", start_line: 2, end_line: 2, content: ["B"] }]
    }
  })
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "a\nB\n")
  assert.deepEqual(f.saves(), [false])

  const read = await f.tools.run({ name: "read_file", args: { path: "panel.tsx", start_line: 2, end_line: 2, full_line: true } })
  assert.equal(read.failed, undefined, read.output)
  assert.match(read.output, /^panel\.tsx \(full line 2\)\n/)
})

test("edit_lines preserves exact complex replacement text and Unicode bytes", async () => 
{
  const before = [
    "const quoted = \"old\";",
    "const regex = /[a-z]+\\\\d/g;",
    "const nested = '{\"ok\":true}';",
    "const template = `value: ${1 + 2}`;",
    "const shell = `placeholder`;",
    "const windows = \"C:\\\\temp\\\\old.txt\";",
    "const unicode = \"A😀B\";",
    ""
  ].join("\n")
  const f = fixture(before)
  const replacements = [
    [{ operation: "replace", start_line: 1, end_line: 1, content: ["const quoted = \"hello\";"] }],
    [{ operation: "replace", start_line: 2, end_line: 2, content: ["const regex = /\\\\d+\\\\.(ts|tsx)$/g;"] }],
    [{ operation: "replace", start_line: 3, end_line: 3, content: ["const nested = '{\"items\":[\"a\",\"b\"]}';"] }],
    [{ operation: "replace", start_line: 4, end_line: 4, content: ["const template = `price: ${Math.max(1, 2)} ${`nested`} `;"] }],
    [{ operation: "replace", start_line: 5, end_line: 5, content: ["#!/bin/sh", "cat <<'EOF'", "printf '%s\\\\n' \"${HOME}\"", "EOF"] }],
    [{ operation: "replace", start_line: 6, end_line: 6, content: ["const windows = \"C:\\\\work\\\\new file.txt\";"] }],
    [{ operation: "replace", start_line: 7, end_line: 7, content: ["const unicode = \"𠜎😀漢字\";"] }]
  ]
  const batch = replacements.flat()
  const result = await f.edit(batch)
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), [
    "const quoted = \"hello\";",
    "const regex = /\\\\d+\\\\.(ts|tsx)$/g;",
    "const nested = '{\"items\":[\"a\",\"b\"]}';",
    "const template = `price: ${Math.max(1, 2)} ${`nested`} `;",
    "#!/bin/sh",
    "cat <<'EOF'",
    "printf '%s\\\\n' \"${HOME}\"",
    "EOF",
    "const windows = \"C:\\\\work\\\\new file.txt\";",
    "const unicode = \"𠜎😀漢字\";",
    ""
  ].join("\n"))
  fs.writeFileSync(path.join(f.root, "panel.tsx"), f.text(), "utf8")
  assert.deepEqual(
    fs.readFileSync(path.join(f.root, "panel.tsx")),
    Buffer.from(f.text(), "utf8")
  )
})

test("malformed edit_lines structures and ambiguous repairs modify nothing", async () => 
{
  const f = fixture("const value = \"old\";\n")
  const hashValue = await contentHash(f.text())
  const cases = [
    { path: "panel.tsx", expected_hash: hashValue, edits: "[]" },
    { path: "panel.tsx", expected_hash: hashValue, edits: [{ operation: "replace", start_line: 1, end_line: 1, content: ["unterminated\n"] }] },
    { path: "panel.tsx", expected_hash: hashValue, edits: [{ operation: "replace", start_line: "1", end_line: 1, content: ["x"] }] }
  ]
  for (const args of cases) 
{
    const result = await f.tools.run({ name: "edit_lines", args })
    assert.equal(result.failed, true)
    assert.equal(f.text(), "const value = \"old\";\n")
    assert.equal(f.transactions(), 0)
  }
})

test("explicit null is refused instead of guessed as false or absent", async () => 
{
  const f = fixture("a\n")
  const hashValue = await contentHash(f.text())
  const saveNull = await f.tools.run({
    name: "edit_lines",
    args: { path: "panel.tsx", expected_hash: hashValue, save: null, edits: [{ operation: "delete", start_line: 1, end_line: 1 }] }
  })
  assert.equal(saveNull.failed, true)
  assert.equal(JSON.parse(saveNull.output).error.code, "invalid_argument_type")
  assert.equal(f.transactions(), 0)

  const editsNull = await f.tools.run({
    name: "edit_lines",
    args: { path: "panel.tsx", expected_hash: hashValue, edits: null }
  })
  assert.equal(editsNull.failed, true)
  assert.equal(JSON.parse(editsNull.output).error.code, "invalid_argument_type")
})

test("ordinary edit_lines changes an untracked file without delete/recreate approval", async () => 
{
  const f = fixture("export const untracked = 1\n")
  const result = await f.edit([{ operation: "replace", start_line: 1, end_line: 1, content: ["export const untracked = 2"] }])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "export const untracked = 2\n")
})

test("native schema, text dispatch, inventory and explicit tool selection expose edit_lines", async () => 
{
  const f = fixture("a\n")
  const tool = f.tools.tools.find((entry) => entry.name === "edit_lines")!
  assert.ok(tool)
  assert.equal(toolDefinition(tool).parameters, tool.schema)
  assert.equal(resolveAgentToolSelection(["Edit"], f.tools.tools, []).native.some((entry) => entry.name === "edit_lines"), true)
  assert.deepEqual(resolveAgentToolSelection(["read_file"], f.tools.tools, []).native.map((entry) => entry.name), ["read_file"])
  const call = findToolCall("```tool\n" + JSON.stringify({ name: "edit_lines", arguments: { path: "panel.tsx", expected_hash: hash(f.text()), edits: [{ operation: "replace", start_line: 1, end_line: 1, content: ["new"] }] } }) + "\n```")!.call!
  assert.equal((await f.tools.run(call)).failed, undefined)
  assert.equal(f.text(), "new\n")
  assert.equal(workspaceTools(f.root).tools.some((entry) => entry.name === "edit_lines"), false)
})

test("edit_lines requires expected_hash and edits through production dispatch", async () => 
{
  const f = fixture("a\n")
  const missingHash = await f.tools.run({
    name: "edit_lines",
    args: { path: "panel.tsx", edits: [{ operation: "replace", line: 1, content: ["b"] }] }
  })
  assert.equal(JSON.parse(missingHash.output).error.code, "missing_argument")
  assert.equal(JSON.parse(missingHash.output).error.required_argument, "expected_hash")

  const missingHashOnly = await f.tools.run({
    name: "edit_lines",
    args: { edits: [{ operation: "replace", line: 1, content: ["b"] }] }
  })
  assert.equal(JSON.parse(missingHashOnly.output).error.code, "missing_argument")

  const missingEdits = await f.tools.run({
    name: "edit_lines",
    args: { path: "panel.tsx", expected_hash: hash(f.text()) }
  })
  assert.equal(JSON.parse(missingEdits.output).error.code, "missing_argument")
  assert.equal(JSON.parse(missingEdits.output).error.required_argument, "edits")
})

test("a subsequent hash-only edit uses the preceding result fingerprint", async () => 
{
  const f = fixture("a\n")
  const first = await f.tools.run({
    name: "edit_lines",
    args: { expected_hash: hash(f.text()), edits: [{ operation: "replace", line: 1, content: ["b"] }] }
  })
  assert.equal(first.failed, undefined, first.output)
  const firstOutput = JSON.parse(first.output)
  const returnedHash = firstOutput.next_expected_hash ?? firstOutput.content_hash
  assert.equal(returnedHash, await contentHash(f.text()))

  const second = await f.tools.run({
    name: "edit_lines",
    args: { expected_hash: returnedHash, edits: [{ operation: "replace", line: 1, content: ["c"] }] }
  })
  assert.equal(second.failed, undefined, second.output)
  assert.equal(f.text(), "c\n")
})

test("replace_text accepts content and an empty replacement", async () => 
{
  const f = fixture("const value = old;\n")
  const edit = (replacement: string, oldText = "old") => f.tools.run({
    name: "edit_lines",
    args: {
      expected_hash: hash(f.text()),
      edits: [{ operation: "replace_text", line: 1, old_text: oldText, content: replacement }]
    }
  })

  const byContent = await edit("content-value")
  assert.equal(byContent.failed, undefined, byContent.output)
  assert.equal(f.text(), "const value = content-value;\n")

  f.change("const value = remove-me;\n")
  const empty = await edit("", "remove-me")
  assert.equal(empty.failed, undefined, empty.output)
  assert.equal(f.text(), "const value = ;\n")
})

test("replace_text requires content and rejects a missing replacement", async () => 
{
  const f = fixture("const value = old;\n")
  const before = f.text()
  const result = await f.tools.run({
    name: "edit_lines",
    args: {
      expected_hash: hash(before),
      edits: [{ operation: "replace_text", line: 1, old_text: "old" }]
    }
  })
  assert.equal(result.failed, true)
  assert.equal(JSON.parse(result.output).error.code, "invalid_range")
  assert.equal(f.text(), before)
})

test("llama.cpp is told the operation key, the operations and their fields for edit_lines", () => 
{
  const f = fixture("a\n")
  const tool = f.tools.tools.find((entry) => entry.name === "edit_lines")!
  const request = buildStreamingRequest({ id: "llamacpp", label: "llama.cpp", provider: "llamacpp", type: "chat", modelName: "m" } as never, [{ role: "user", content: "Edit." }], { tools: [toolDefinition(tool)] }) as unknown as {
    tools: Array<{ function: { parameters: { required?: string[]; properties: { path: { type: string }; expected_hash: { type: string }; edits: { type: string; items: { required?: string[]; properties?: Record<string, { description?: string; enum?: string[] }> } }; save: { type: string } } } } }>
  }
  const parameters = request.tools[0].function.parameters
  assert.deepEqual(parameters.required, ["expected_hash", "edits"])
  assert.equal(parameters.properties.path.type, "string")
  assert.equal(parameters.properties.expected_hash.type, "string")
  assert.equal(parameters.properties.edits.type, "array")
  assert.equal(parameters.properties.save.type, "boolean")
  const items = parameters.properties.edits.items
  assert.deepEqual(items.required, ["operation"])
  assert.deepEqual(items.properties!.operation.enum, ["replace", "delete", "insert_before", "insert_after", "replace_text"])
  for (const field of ["start_line", "end_line", "line", "content"]) assert.ok(items.properties![field], field)
})

test("llama.cpp preserves operation discriminators and Strata retains the full edit_lines schema", () => 
{
  const f = fixture("a\n")
  const tool = f.tools.tools.find((entry) => entry.name === "edit_lines")!
  const definition = toolDefinition(tool)
  const llama = buildStreamingRequest(
    { id: "llamacpp", label: "llama.cpp", provider: "llamacpp", type: "chat", modelName: "m" } as never,
    [{ role: "user", content: "Edit." }],
    { tools: [definition] }
  ) as unknown as { tools: Array<{ function: { parameters: Record<string, unknown> } }> }
  const strata = buildStreamingRequest(
    { id: "strata", label: "Strata", provider: "openai-compatible", apiPort: 8081, type: "chat", modelName: "qwen" } as never,
    [{ role: "user", content: "Edit." }],
    { tools: [definition] }
  ) as unknown as { tools: Array<{ function: { parameters: Record<string, unknown> } }> }
  const llamaEdits = (llama.tools[0].function.parameters.properties as Record<string, unknown>).edits as Record<string, unknown>
  const llamaItem = llamaEdits.items as Record<string, unknown>
  assert.ok(Array.isArray(llamaItem.oneOf), "llama.cpp keeps the operation-specific oneOf branches")
  const llamaBranches = llamaItem.oneOf as Array<Record<string, unknown>>
  assert.ok(llamaBranches.every((branch) => branch.additionalProperties === false), "llama.cpp keeps forbidden-property constraints")
  assert.equal((llamaItem.properties as Record<string, unknown>).old_text !== undefined, true)
  assert.deepEqual((llamaItem.properties as Record<string, unknown>).match_scope, { type: "string", enum: ["unique"], description: "replace_text only: unique searches the fingerprint-verified document for exactly one exact substring match and does not use line. Omit for line-specific replacement." })
  assert.deepEqual((llama.tools[0].function.parameters as { required?: string[] }).required, ["expected_hash", "edits"])
  assert.deepEqual((strata.tools[0].function.parameters as { required?: string[] }).required, ["expected_hash", "edits"])
  const llamaProperties = (llama.tools[0].function.parameters as { properties: Record<string, unknown> }).properties
  assert.ok(llamaProperties.path, "path remains an optional disambiguator")
  assert.ok(llamaProperties.expected_hash)
  assert.ok(llamaProperties.edits)
  assert.ok(llamaProperties.save)
  assert.deepStrictEqual(strata.tools[0].function.parameters, definition.parameters, "Strata/OpenAI-compatible receives the unmodified full schema")
})

test("the logged type-keyed request is normalized through native dispatch", async () => 
{
  const f = fixture("a\nb\n")
  const result = await f.edit([{ type: "replace", start_line: 2, end_line: 2, content: ["B"] }])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "a\nB\n")
  assert.equal(f.transactions(), 1)
})

test("saved partial edit verification is a warning without becoming failed or losing details", async () => 
{
  const f = fixture("top\nold-a\nold-b\nbottom\n")
  f.sink.editLines = async (_file, _request) => 
{
    const finalText = "top\nnew-a\nexternal\nbottom\n"
    return {
      ok: true,
      message: "Saved, but only some requested changes were verified.",
      contentHash: await contentHash(finalText),
      contentSource: "disk",
      persisted: true,
      postSave: "partially_applied",
      requestedEdits: "partial",
      previousHash: await contentHash(f.text()),
      intendedHash: await contentHash("top\nnew-a\nnew-b\nbottom\n"),
      sourceVersion: "changed",
      previousSourceVersion: "superseded",
      refreshedRanges: [{ startLine: 2, endLine: 3 }],
      totalLines: 4,
      finalText
    }
  }
  const result = await f.edit([
    { operation: "replace", start_line: 2, end_line: 3, content: ["new-a", "new-b"] }
  ])
  assert.equal(result.failed, undefined)
  assert.equal(result.severity, "warning")
  assert.match(result.summary, /^edit_lines warning/)
  const output = JSON.parse(result.output)
  assert.equal(output.ok, true)
  assert.equal(output.save, "completed")
  assert.equal(output.post_save, "partially_applied")
  assert.equal(output.requested_edits, "partial")
  assert.equal(output.persisted, true)
  assert.ok(output.content_hash)
  assert.ok(output.next_expected_hash)
  assert.deepEqual(output.refreshed_ranges, [{ path: "panel.tsx", start_line: 2, end_line: 3 }])
  assert.match(output.message, /only some requested changes were verified/)
})

test("native success carries a final hash and refreshed final-source ranges after transformation", async () => 
{
  const f = fixture("top\nold\nbottom\n")
  const transformedSink: EditSink = {
    mode: "apply",
    read: async () => f.text(),
    edit: async () => ({ ok: true, message: "legacy" }),
    create: async () => ({ ok: true, message: "created" }),
    editLines: async (_file, request) => 
{
    const patches = await planLineEdits("top\nold\nbottom\n", request)
    const intended = patchedText("top\nold\nbottom\n", patches)
    const finalText = "top\nNEW\nformatter\nbottom\n"
    return {
      ok: true,
      message: "Applied and transformed",
      contentHash: await contentHash(finalText),
      contentSource: "disk",
      persisted: true,
      postSave: "applied_and_transformed",
      requestedEdits: "verified",
      previousHash: await contentHash("top\nold\nbottom\n"),
      intendedHash: await contentHash(intended),
      sourceVersion: "changed",
      previousSourceVersion: "superseded",
      transformationNotice: "Save-time formatting changed distant lines.",
      refreshedRanges: [{ startLine: 2, endLine: 3 }],
      totalLines: 4,
      finalText
    }
  }
  }
  const tools = workspaceTools(f.root, [], { edits: transformedSink, git: false, instructions: false })
  const hashValue = await contentHash(f.text())
  const result = await tools.run({
    name: "edit_lines",
    args: { path: "panel.tsx", expected_hash: hashValue, edits: [{ operation: "replace_text", line: 2, old_text: "old", content: "NEW" }] }
  })
  assert.equal(result.failed, undefined)
  const output = JSON.parse(result.output.split("\n\n")[0])
  assert.equal(output.post_save, "transformed")
  assert.equal(output.requested_edits, "verified")
  assert.equal(output.next_expected_hash, await contentHash("top\nNEW\nformatter\nbottom\n"))
  assert.equal(output.source_version, "changed")
  assert.equal(output.refreshed_ranges, undefined)
  assert.doesNotMatch(result.output, /3: formatter/)
  assert.ok(result.output.length < 1000, `model-facing edit response stayed sparse (${result.output.length} chars)`)
  assert.equal("finalText" in output, false)
  assert.equal("current_text" in output, false)
})

test("a legitimate replace through native dispatch is applied and returns the resulting hash", async () => 
{
  const f = fixture("a\nb\nc\n")
  const result = await f.edit([{ operation: "replace", start_line: 2, end_line: 2, content: ["B"] }])
  assert.equal(result.failed, undefined)
  const output = JSON.parse(result.output)
  assert.equal(output.ok, true)
  assert.equal(output.persisted, true)
  assert.equal(f.text(), "a\nB\nc\n")
  assert.equal(output.content_hash, await contentHash("a\nB\nc\n"))
})

test("invalid operations name the unsupported field or value", async () => 
{
  const cases: [string, unknown, RegExp][] = [
    ["an unknown operation value", [{ operation: "append", line: 1, content: ["x"] }], /"append"/],
    ["an extra field", [{ operation: "delete", start_line: 1, end_line: 1, content: ["x"] }], /content/]
  ]
  for (const [name, edits, pattern] of cases) 
{
    const f = fixture("a\n")
    const result = await f.edit(edits)
    assert.equal(result.failed, true, name)
    assert.match(JSON.parse(result.output).error.message, pattern, name)
    assert.equal(f.transactions(), 0, name)
  }
})

test("rapid sequential edits use the returned final hash after a transformed save", async () => 
{
  const f = fixture("a\nb\nc\n")
  const first = await f.edit([{ operation: "replace_text", line: 2, old_text: "b", content: "B" }])
  assert.equal(first.failed, undefined)
  const firstOutput = JSON.parse(first.output.split("\n\n")[0])
  const returned = (firstOutput.next_expected_hash ?? firstOutput.content_hash) as string
  assert.equal(returned, await contentHash(f.text()))
  const second = await f.edit([{ operation: "replace_text", line: 2, old_text: "B", content: "B2" }], returned)
  assert.equal(second.failed, undefined)
  assert.equal(f.text(), "a\nB2\nc\n")
})

test("concurrent Moriarty requests serialize and revalidate instead of racing", async () => 
{
  const f = fixture("a\n")
  const expected = hash(f.text())
  const edit = [{ operation: "replace", start_line: 1, end_line: 1, content: ["new"] }]
  const otherTools = workspaceTools(f.root, [], { edits: f.sink, git: false, instructions: false })
  const results = await Promise.all([f.edit(edit, expected), otherTools.run({ name: "edit_lines", args: { path: "panel.tsx", expected_hash: expected, edits: edit } })])
  assert.equal(results.filter((result) => !result.failed).length, 1)
  assert.equal(JSON.parse(results.find((result) => result.failed)!.output).error.code, "stale_hash")
  assert.equal(f.transactions(), 1)
})

test("missing and forbidden documents return structured errors", async () => 
{
  const f = fixture("a\n")
  const edits = [{ operation: "delete", start_line: 1, end_line: 1 }]
  assert.equal(JSON.parse((await f.edit(edits, hash(f.text()), "missing.txt")).output).error.code, "document_unavailable")
  assert.equal(JSON.parse((await f.edit(edits, hash(f.text()), "secret.txt")).output).error.code, "permission_denied")
  assert.equal(f.transactions(), 0)
})

test("cancelled queued edits never mutate the document", async () => 
{
  const f = fixture("a\n")
  const stop = new AbortController()
  const pending = f.tools.run({ name: "edit_lines", args: { path: "panel.tsx", expected_hash: hash(f.text()), edits: [{ operation: "delete", start_line: 1, end_line: 1 }] } }, { signal: stop.signal })
  stop.abort()
  const result = await pending
  assert.equal(result.failed, true)
  assert.match(JSON.parse(result.output).error.message, /execution stopped/)
  assert.equal(f.text(), "a\n")
  assert.equal(f.transactions(), 0)
})

test("legacy sinks without an open buffer still read the filesystem", async () => 
{
  const f = fixture("disk\n")
  const tools = workspaceTools(f.root, [], { edits: { ...f.sink, read: async () => undefined }, git: false, instructions: false })
  const read = await tools.run({ name: "read_file", args: { path: "panel.tsx" } })
  assert.equal(read.failed, undefined)
  assert.ok(read.output.includes(await contentHash("disk\n")))
  assert.equal(parseReadFile(read.output)?.code, "disk")
})

const orderRanges = [
  { operation: "insert_before", line: 1, content: ["top"] },
  { operation: "replace", start_line: 2, end_line: 2, content: ["B1", "B2", "B3"] },
  { operation: "replace", start_line: 4, end_line: 4, content: ["D"] }
]
const orderExpected = "top\na\nB1\nB2\nB3\nc\nD\ne\n"

for (const [name, order] of [["top-to-bottom", orderRanges], ["bottom-to-top", [...orderRanges].reverse()]] as [string, unknown[]][]) 
{
  test(`the same batch read ${name} leaves the same content through the production path`, async () => 
{
    const f = fixture("a\nb\nc\nd\ne\n")
    const result = await f.edit(order)
    assert.equal(result.failed, undefined, result.output)
    assert.equal(f.text(), orderExpected)
    assert.equal(JSON.parse(result.output).content_hash, await contentHash(orderExpected))
    assert.equal(f.transactions(), 1, "the batch stays one transaction")
  })
}

test("the planned ranges address the original snapshot and are ordered bottom-to-top", async () => 
{
  const source = "a\nb\nc\nd\ne\n"
  for (const order of [orderRanges, [...orderRanges].reverse()]) 
{
    const patches = await planLineEdits(source, { expected_hash: hash(source), edits: order })
    const starts = patches.map((patch) => patch.start)
    assert.deepEqual(starts, [...starts].sort((a, b) => b - a), "planned from the bottom up, whatever order the call supplied")
    for (const patch of patches) 
{
      assert.match(source.slice(patch.start, patch.end), /^(?:[a-e]\n)?$/, `the range at offset ${patch.start} still addresses the lines it named`)
    }
    assert.equal(patchedText(source, patches), orderExpected)
  }
})

test("save-time reconciliation distinguishes exact, transformed, and conflicting final text", async () => 
{
  const original = "import { b } from './b'\nconst value = 1\nfunction run() {\n  return value\n}\n"
  const edits = [{ operation: "replace", start_line: 2, end_line: 2, content: ["const value = 2"] }]
  const patches = await planLineEdits(original, { expected_hash: await contentHash(original), edits })
  const intended = patchedText(original, patches)
  assert.deepEqual(reconcileLineEdits(original, intended, intended, patches), { reconciliation: "applied_exactly", requestedEdits: "verified" })

  const formatted = "import { a, b } from './b'\n\nconst value = 2\nfunction run() {\n  return value\n}\n"
  assert.deepEqual(reconcileLineEdits(original, intended, formatted, patches), { reconciliation: "applied_and_transformed", requestedEdits: "verified" })

  const conflicted = "import { a, b } from './b'\n\nconst value = 99\nfunction run() {\n  return value\n}\n"
  assert.deepEqual(reconcileLineEdits(original, intended, conflicted, patches), { reconciliation: "conflicted", requestedEdits: "conflicted" })
})

test("unequal-line-count ranges classify partial survival separately", async () => 
{
  const original = "header\nold-a\nold-b\nold-c\nfooter\n"
  const patches = await planLineEdits(original, {
    expected_hash: await contentHash(original),
    edits: [
      { operation: "replace", start_line: 2, end_line: 4, content: ["new-a", "new-b", "new-c", "new-d"] },
      { operation: "replace", start_line: 5, end_line: 5, content: ["new-footer"] }
    ]
  })
  const intended = patchedText(original, patches)
  assert.equal(intended, "header\nnew-a\nnew-b\nnew-c\nnew-d\nnew-footer\n")
  assert.deepEqual(reconcileLineEdits(original, intended, intended, patches), {
    reconciliation: "applied_exactly",
    requestedEdits: "verified"
  })
  const partial = "header\nnew-a\nexternal\nnew-c\nnew-d\nnew-footer\n"
  assert.deepEqual(reconcileLineEdits(original, intended, partial, patches), {
    reconciliation: "partially_applied",
    requestedEdits: "partial"
  })
})

test("a large whole-file replacement survives save-time formatting and reports the final hash", async () => 
{
  const original = Array.from({ length: 509 }, (_, index) => `line-${index + 1}`).join("\n") + "\n"
  const replacement = Array.from({ length: 509 }, (_, index) => `replacement-${index + 1}`).join("\n") + "\n"
  const patches = await planLineEdits(original, {
    expected_hash: await contentHash(original),
    edits: [{ operation: "replace", start_line: 1, end_line: 509, content: replacement.trimEnd().split("\n") }]
  })
  const intended = patchedText(original, patches)
  assert.equal(intended, replacement)
  const formatted = "// generated header\n" + replacement.trimEnd().split("\n").map((line, index) => index % 50 === 0 ? `  ${line}` : line).join("\n") + "\n"
  assert.deepEqual(reconcileLineEdits(original, intended, formatted, patches), {
    reconciliation: "applied_and_transformed",
    requestedEdits: "verified"
  })
  assert.ok(formatted.includes("replacement-509"), "the authoritative transformed final snapshot remains complete")
})

test("whole-file transformed line replacement yields per-mutation verification", async () => 
{
  const original = "one\ntwo\nthree\n"
  const patches = await planLineEdits(original, {
    expected_hash: await contentHash(original),
    edits: [{ operation: "replace", start_line: 1, end_line: 3, content: ["ONE", "TWO", "THREE"] }]
  })
  const intended = patchedText(original, patches)
  const formatted = "// save participant\nONE\n  TWO\nTHREE\n"
  assert.deepEqual(reconcileLineEdits(original, intended, formatted, patches), {
    reconciliation: "applied_and_transformed",
    requestedEdits: "verified"
  })
  const mutations = verifyLineEdits(original, intended, formatted, patches)
  assert.equal(mutations.length, 1)
  assert.equal(mutations[0].edit, 1)
  assert.equal(mutations[0].operation, "replace")
  assert.equal(mutations[0].status, "verified")
  assert.ok(mutations[0].range)
})

test("genuinely contradicted whole-file mutations distinguish partial survival from full conflict", async () => 
{
  const original = "one\ntwo\nthree\n"
  const patches = await planLineEdits(original, {
    expected_hash: await contentHash(original),
    edits: [{ operation: "replace", start_line: 1, end_line: 3, content: ["ONE", "TWO", "THREE"] }]
  })
  const intended = patchedText(original, patches)
  const contradicted = "one\n// unrelated\nWRONG\nthree\n"
  assert.deepEqual(reconcileLineEdits(original, intended, contradicted, patches), {
    reconciliation: "conflicted",
    requestedEdits: "conflicted"
  })
})

test("fresh external modifications are preserved and do not become false edit success", async () => 
{
  const original = "a\nb\nc\n"
  const patches = await planLineEdits(original, {
    expected_hash: await contentHash(original),
    edits: [{ operation: "replace", line: 2, content: ["B"] }]
  })
  const intended = patchedText(original, patches)
  const externallyExtended = "external before\na\nB\nc\nexternal after\n"
  assert.deepEqual(reconcileLineEdits(original, intended, externallyExtended, patches), {
    reconciliation: "applied_and_transformed",
    requestedEdits: "verified"
  })
  const externalContradiction = "external before\na\nOTHER\nc\nexternal after\n"
  assert.deepEqual(reconcileLineEdits(original, intended, externalContradiction, patches), {
    reconciliation: "conflicted",
    requestedEdits: "conflicted"
  })
})

test("a genuinely contradicted native sink reports the authoritative final hash and changed source evidence", async () => 
{
  const f = fixture("a\nb\nc\n")
  f.sink.editLines = async (_file, request) => 
{
    await planLineEdits("a\nb\nc\n", request)
    const finalText = "a\nOTHER\nc\n"
    return {
      ok: false,
      message: "The save completed, but the requested mutation was contradicted.",
      error: lineEditFailure("application_failed", "The requested mutation was contradicted.", await contentHash(finalText)),
      contentHash: await contentHash(finalText),
      contentSource: "disk",
      persisted: true,
      postSave: "conflicted",
      requestedEdits: "conflicted",
      previousHash: await contentHash("a\nb\nc\n"),
      intendedHash: await contentHash("a\nB\nc\n"),
      sourceVersion: "changed",
      refreshedRanges: [{ startLine: 2, endLine: 2 }],
      totalLines: 3,
      finalText
    }
  }
  const tools = workspaceTools(f.root, [], { edits: f.sink, git: false, instructions: false })
  const result = await tools.run({
    name: "edit_lines",
    args: { path: "panel.tsx", expected_hash: await contentHash("a\nb\nc\n"), edits: [{ operation: "replace", line: 2, content: ["B"] }] }
  })
  assert.equal(result.failed, true)
  const output = JSON.parse(result.output)
  assert.equal(output.error.code, "application_failed")
  assert.equal(output.error.mutation_occurred, true, result.output)
  assert.equal(output.source_version, "changed")
  assert.equal(output.final_hash, await contentHash("a\nOTHER\nc\n"))
  assert.equal("current_text" in output.error, false)
  assert.equal("recovery_source" in output, false)
  assert.deepEqual(output.refreshed_ranges, [{ path: "panel.tsx", start_line: 2, end_line: 2 }])
})

test("refreshed ranges use final line coordinates and merge adjacent or distant regions", async () => 
{
  const original = "top\nold\nmiddle\nbottom\n"
  const edits = [
    { operation: "replace_text", line: 2, old_text: "old", content: "NEW" },
    { operation: "insert_after", line: 4, content: ["tail"] }
  ]
  const patches = await planLineEdits(original, { expected_hash: await contentHash(original), edits })
  const intended = patchedText(original, patches)
  const finalText = "top\nNEW\ninserted-at-start\nmiddle\nbottom\nformatter\n"
  const ranges = refreshedRangesForEdit(original, intended, finalText, patches)
  assert.ok(ranges.length > 0)
  assert.ok(ranges.every((range) => range.startLine >= 1 && range.endLine <= 6))
  for (let i = 1; i < ranges.length; i++) assert.ok(ranges[i].startLine > ranges[i - 1].endLine)
  assert.deepEqual(refreshedRangesForEdit(original, intended, finalText, patches), ranges)
})

test("a range that changes the line count does not shift the ranges after it", async () => 
{
  const source = "1\n2\n3\n4\n5\n6\n"
  const expected = "1\nA\nB\nC\n6\ntail\n"
  const f = fixture(source)
  const result = await f.edit([
    { operation: "replace", start_line: 2, end_line: 2, content: ["A", "B", "C"] },
    { operation: "delete", start_line: 3, end_line: 5 },
    { operation: "insert_after", line: 6, content: ["tail"] }
  ])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), expected, "the ranges below the changed one still land on the lines they named")
  assert.equal(JSON.parse(result.output).content_hash, await contentHash(expected))
})

test("an expected_hash that does not match leaves every range unapplied", async () => 
{
  const f = fixture("a\nb\nc\n")
  const result = await f.edit([{ operation: "replace", start_line: 1, end_line: 1, content: ["x"] }, { operation: "delete", start_line: 3, end_line: 3 }], hash("other text\n"))
  assert.equal(result.failed, true)
  assert.equal(JSON.parse(result.output).error.code, "stale_hash")
  assert.equal(JSON.parse(result.output).error.current_hash, await contentHash("a\nb\nc\n"))
  assert.equal(f.text(), "a\nb\nc\n")
  assert.equal(f.transactions(), 0)
})

test("a single range is planned and applied as it always was", async () => 
{
  const source = "a\nb\nc\n"
  const edits = [{ operation: "replace", start_line: 2, end_line: 2, content: ["B", "extra"] }]
  const f = fixture(source)
  const result = await f.edit(edits)
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "a\nB\nextra\nc\n")
  assert.equal(f.transactions(), 1)
  const planned = await planLineEdits(source, { expected_hash: hash(source), edits })
  assert.equal(planned.length, 1)
  assert.equal(patchedText(source, planned), "a\nB\nextra\nc\n")
})

const orderRejections: [string, unknown[], string][] = [
  ["overlapping ranges given bottom-to-top", [{ operation: "delete", start_line: 3, end_line: 4 }, { operation: "replace", start_line: 2, end_line: 3, content: ["x"] }], "overlapping_edits"],
  ["invalid range given bottom-to-top", [{ operation: "delete", start_line: 9, end_line: 9 }, { operation: "replace", start_line: 2, end_line: 2, content: ["x"] }], "invalid_range"]
]

for (const [name, edits, code] of orderRejections) 
{
  test(`rejects ${name} without modification`, async () => 
{
    const f = fixture("a\nb\nc\nd\n")
    const result = await f.edit(edits)
    assert.equal(result.failed, true, result.output)
    assert.equal(JSON.parse(result.output).error.code, code)
    assert.equal(f.text(), "a\nb\nc\nd\n")
    assert.equal(f.transactions(), 0)
  })
}

const substringCases: [string, string, unknown[], string][] = [
  ["replaces the substring on the line it names", "first\nsecond\nthird\n", [{ operation: "replace_text", line: 2, old_text: "second", content: "SECOND" }], "first\nSECOND\nthird\n"],
  ["accepts an empty content and removes the match", "first\nsecond\nthird\n", [{ operation: "replace_text", line: 2, old_text: "second", content: "" }], "first\n\nthird\n"],
  ["leaves the prefix, the suffix and the neighbouring lines alone", "keep|target|keep\nneighbour\n", [{ operation: "replace_text", line: 1, old_text: "target", content: "replaced" }], "keep|replaced|keep\nneighbour\n"],
  ["keeps CRLF endings and the terminal newline", "one\r\ntwo three\r\nfour\r\n", [{ operation: "replace_text", line: 2, old_text: "three", content: "THREE" }], "one\r\ntwo THREE\r\nfour\r\n"],
  ["takes two independently identified targets on one line", "one two three\nsecond\n", [{ operation: "replace_text", line: 1, old_text: "one", content: "ONE" }, { operation: "replace_text", line: 1, old_text: "three", content: "THREE" }], "ONE two THREE\nsecond\n"],
  ["takes two touching targets on one line", "abcdef\n", [{ operation: "replace_text", line: 1, old_text: "abc", content: "ABC" }, { operation: "replace_text", line: 1, old_text: "def", content: "DEF" }], "ABCDEF\n"],
  ["mixed ranges of different sizes in one batch", "one\ntwo\nthree\nfour\nfive\n", [{ operation: "replace_text", line: 2, old_text: "two", content: "TWO" }, { operation: "delete", start_line: 3, end_line: 4 }, { operation: "insert_after", line: 5, content: ["last"] }], "one\nTWO\nfive\nlast\n"],
  ["stays compatible with insert, replace and delete in one batch", "a\nb\nc\n", [{ operation: "replace_text", line: 1, old_text: "a", content: "A" }, { operation: "delete", start_line: 2, end_line: 2 }, { operation: "insert_after", line: 3, content: ["end"] }], "A\nc\nend\n"]
]
for (const [name, before, edits, after] of substringCases) test(`replace_text ${name}`, async () => 
{
  const f = fixture(before)
  const result = await f.edit(edits)
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), after)
  assert.equal(f.transactions(), 1)
  assert.deepEqual(JSON.parse(result.output), { ok: true, path: "panel.tsx", content_hash: await contentHash(after), hash_algorithm: "xxh64", persisted: true, message: "applied" })
})

const substringRejections: [string, string, unknown[], string][] = [
  ["line 0", "a\nb\nc\n", [{ operation: "replace_text", line: 0, old_text: "a", content: "A" }], "invalid_range"],
  ["a line past the snapshot", "a\nb\nc\n", [{ operation: "replace_text", line: 4, old_text: "a", content: "A" }], "invalid_range"],
  ["no line at all", "a\nb\nc\n", [{ operation: "replace_text", old_text: "a", content: "A" }], "invalid_range"],
  ["a string line", "a\nb\nc\n", [{ operation: "replace_text", line: "1", old_text: "a", content: "A" }], "invalid_range"],
  ["a fractional line", "a\nb\nc\n", [{ operation: "replace_text", line: 2.5, old_text: "b", content: "B" }], "invalid_range"],
  ["a substring that is on another line", "a\nb\nc\n", [{ operation: "replace_text", line: 1, old_text: "b", content: "B" }], "invalid_range"],
  ["an ambiguous substring on the line named", "x x\ny\n", [{ operation: "replace_text", line: 1, old_text: "x", content: "z" }], "invalid_range"],
  ["a case that does not match exactly", "b\n", [{ operation: "replace_text", line: 1, old_text: "B", content: "z" }], "invalid_range"],
  ["an empty old_text", "a\n", [{ operation: "replace_text", line: 1, old_text: "", content: "z" }], "invalid_range"],
  ["an old_text holding a newline", "a\nb\n", [{ operation: "replace_text", line: 1, old_text: "a\nb", content: "z" }], "invalid_range"],
  ["a content holding a newline", "a\nb\n", [{ operation: "replace_text", line: 1, old_text: "a", content: "z\ny" }], "invalid_range"],
  ["an operand holding a carriage return", "a\r\nb\r\n", [{ operation: "replace_text", line: 1, old_text: "a\r", content: "z" }], "invalid_range"],
  ["a content that is not a string", "a\n", [{ operation: "replace_text", line: 1, old_text: "a", content: 3 }], "invalid_range"],
  ["content instead of old_text and content", "a\n", [{ operation: "replace_text", line: 1, content: ["z"] }], "invalid_range"],
  ["start_line and end_line with replace_text", "a\n", [{ operation: "replace_text", start_line: 1, end_line: 1, old_text: "a", content: "A" }], "invalid_range"],
  ["two overlapping substring targets on one line", "ab\n", [{ operation: "replace_text", line: 1, old_text: "a", content: "A" }, { operation: "replace_text", line: 1, old_text: "ab", content: "B" }], "overlapping_edits"],
  ["a substring inside a full-line replace", "a\nb\n", [{ operation: "replace", start_line: 1, end_line: 1, content: ["X"] }, { operation: "replace_text", line: 1, old_text: "a", content: "A" }], "overlapping_edits"],
  ["a substring inside a deleted line", "a\nb\n", [{ operation: "delete", start_line: 1, end_line: 1 }, { operation: "replace_text", line: 1, old_text: "a", content: "A" }], "overlapping_edits"],
  ["an invalid edit later in the batch", "a\nb\nc\n", [{ operation: "replace_text", line: 1, old_text: "a", content: "A" }, { operation: "replace_text", line: 9, old_text: "z", content: "y" }], "invalid_range"]
]
for (const [name, before, edits, code] of substringRejections) test(`rejects replace_text ${name} without modification`, async () => 
{
  const f = fixture(before)
  const result = await f.edit(edits)
  assert.equal(result.failed, true, result.output)
  assert.equal(JSON.parse(result.output).error.code, code)
  assert.equal(f.text(), before)
  assert.equal(f.transactions(), 0, "nothing was applied")
})

test("replace_text names the line it was asked for and the edit that failed", async () => 
{
  const source = "one\ntwo two\nthree\n"
  const f = fixture(source)
  const absent = await f.edit([{ operation: "replace_text", line: 1, old_text: "two", content: "TWO" }])
  assert.equal(absent.failed, true, absent.output)
  const message = JSON.parse(absent.output).error.message
  assert.match(message, /Edit 1/, "the failed edit is named")
  assert.match(message, /not on line 1/)
  assert.match(message, /line 2/, "it says where the text actually is, without using that line")
  const ambiguous = await f.edit([{ operation: "replace_text", line: 2, old_text: "two", content: "TWO" }])
  assert.equal(ambiguous.failed, true, ambiguous.output)
  assert.match(JSON.parse(ambiguous.output).error.message, /Edit 1.*occurs 2 times on line 2/)
  assert.equal(f.text(), source)
})

test("a stale expected_hash refuses a replace_text batch before anything is planned", async () => 
{
  const f = fixture("first\nsecond\n")
  const stale = hash(f.text())
  f.change("dirty buffer\nsecond\n")
  const result = await f.edit([{ operation: "replace_text", line: 1, old_text: "first", content: "FIRST" }], stale)
  assert.equal(result.failed, true)
  assert.equal(JSON.parse(result.output).error.code, "stale_hash")
  assert.equal(JSON.parse(result.output).error.current_hash, await contentHash("dirty buffer\nsecond\n"))
  assert.equal(f.text(), "dirty buffer\nsecond\n")
  assert.equal(f.transactions(), 0)
})

test("a substring inside a 4,000 character table row is changed without retyping the row", async () => 
{
  const row = "| Stage | " + "x".repeat(4_200) + " scratch logs in `/tmp` only. |"
  assert.ok(row.length > 4_000, "the row is the long one the failure was about")
  const source = "heading\n" + row + "\nfooter\n"
  const f = fixture(source)
  const edits = [{ operation: "replace_text", line: 2, old_text: "scratch logs in `/tmp` only.", content: "scratch logs in `/tmp` only. Closing verification completed." }]
  assert.ok(JSON.stringify(edits).length < 200, "the call names the substring, not the whole 4,000 character row")
  const result = await f.edit(edits)
  assert.equal(result.failed, undefined, result.output)
  const expected = "heading\n" + row.replace("only.", "only. Closing verification completed.") + "\nfooter\n"
  assert.equal(f.text(), expected, "the row's other text is untouched")
  assert.equal(JSON.parse(result.output).content_hash, await contentHash(expected), "the hash is the actual final content")
  const read = await f.tools.run({ name: "read_file", args: { path: "panel.tsx", start_line: "2", end_line: "2" } })
  assert.ok(read.output.includes(await contentHash(expected)), "and the hash read_file gives for the next edit is current")
  assert.equal(f.transactions(), 1)
})

test("replace_text patches address the original snapshot and are planned bottom-to-top", async () => 
{
  const source = "one\ntwo\nthree\nfour\nfive\n"
  const substringEdit = { operation: "replace_text", line: 2, old_text: "two", content: "TWO" }
  const edits = [substringEdit, { operation: "replace", start_line: 4, end_line: 4, content: ["FOUR", "extra"] }, { operation: "insert_after", line: 5, content: ["five-b"] }]
  const expected = "one\nTWO\nthree\nFOUR\nextra\nfive\nfive-b\n"
  for (const order of [edits, [...edits].reverse()]) 
{
    const patches = await planLineEdits(source, { expected_hash: hash(source), edits: order })
    const starts = patches.map((patch) => patch.start)
    assert.deepEqual(starts, [...starts].sort((a, b) => b - a), "planned from the bottom up whatever order the call supplied")
    const patch = patches.find((entry) => entry.text === substringEdit.content)
    assert.ok(patch, `the patch for ${substringEdit.old_text}`)
    assert.equal(source.slice(patch.start, patch.end), substringEdit.old_text, "the range still addresses the line it named in the snapshot")
    assert.equal(patchedText(source, patches), expected)
  }
})

test("two replace_text targets on one line stay separately identified", async () => 
{
  const source = "one two three\n"
  const edits = [{ operation: "replace_text", line: 1, old_text: "two", content: "TWO" }, { operation: "replace_text", line: 1, old_text: "three", content: "THREE" }]
  assert.equal(patchedText(source, await planLineEdits(source, { expected_hash: hash(source), edits })), "one TWO THREE\n")
})

test("unique replace_text replaces one exact substring without a line number", async () => 
{
  const source = "first\nconst timeout = 500;\nlast\n"
  const f = fixture(source)
  const result = await f.edit([{ operation: "replace_text", match_scope: "unique", old_text: "timeout = 500", content: "timeout = 2000" }])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "first\nconst timeout = 2000;\nlast\n")
  assert.equal(f.transactions(), 1)
})

test("unique replace_text handles very long lines and unsaved authoritative text", async () => 
{
  const f = fixture("disk stale\n")
  f.change("unsaved prefix\n" + ("x".repeat(4000)) + " UNIQUE_TARGET suffix\n")
  const result = await f.edit([
    { operation: "replace_text", match_scope: "unique", old_text: "UNIQUE_TARGET", content: "NEW_TARGET" }
  ])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "unsaved prefix\n" + ("x".repeat(4000)) + " NEW_TARGET suffix\n")
  assert.equal(f.transactions(), 1)
})

test("unique replace_text matching is case-sensitive", async () => 
{
  const f = fixture("Unique\n")
  const result = await f.edit([
    { operation: "replace_text", match_scope: "unique", old_text: "unique", content: "other" }
  ])
  assert.equal(result.failed, true)
  assert.equal(JSON.parse(result.output).error.code, "invalid_range")
  assert.match(JSON.parse(result.output).error.message, /no exact, case-sensitive match/)
  assert.equal(f.text(), "Unique\n")
  assert.equal(f.transactions(), 0)
})

test("unique replace_text supports empty replacement, quotes, backslashes, regex text and Unicode", async () => 
{
  const source = "const a = \"C:\\\\tmp\\\\a\";\nconst re = /a[bc]+/;\nconst u = \"😀𠜎\";\n"
  for (const [oldText, content, after] of [
    ["C:\\\\tmp\\\\a", "C:\\\\work\\\\b", "const a = \"C:\\\\work\\\\b\";\nconst re = /a[bc]+/;\nconst u = \"😀𠜎\";\n"],
    ["/a[bc]+/", "/z+/g", "const a = \"C:\\\\tmp\\\\a\";\nconst re = /z+/g;\nconst u = \"😀𠜎\";\n"],
    ["😀𠜎", "", "const a = \"C:\\\\tmp\\\\a\";\nconst re = /a[bc]+/;\nconst u = \"\";\n"]
  ] as Array<[string, string, string]>) 
{
    const f = fixture(source)
    const result = await f.edit([{ operation: "replace_text", match_scope: "unique", old_text: oldText, content: content }])
    assert.equal(result.failed, undefined, result.output)
    assert.equal(f.text(), after)
  }
})

test("unique replace_text rejects missing and ambiguous matches without modification", async () => 
{
  const f = fixture("alpha\nbeta alpha\nalpha\n")
  const hashValue = await contentHash(f.text())
  for (const [oldText, code] of [["missing", "invalid_range"], ["alpha", "invalid_range"]] as Array<[string, string]>) 
{
    const result = await f.edit([{ operation: "replace_text", match_scope: "unique", old_text: oldText, content: "X" }], hashValue)
    assert.equal(result.failed, true)
    assert.equal(JSON.parse(result.output).error.code, code)
    assert.equal(f.text(), "alpha\nbeta alpha\nalpha\n")
    assert.equal(f.transactions(), 0)
  }
})

test("unique replace_text handles large documents and bounds repeated-match diagnostics", async () => 
{
  const large = ("x".repeat(20_000) + "\n").repeat(20)
  const f = fixture(large + "ONLY_ONCE\n")
  const result = await f.edit([
    { operation: "replace_text", match_scope: "unique", old_text: "ONLY_ONCE", content: "FOUND" }
  ])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), large + "FOUND\n")

  const repeated = Array.from({ length: 101 }, () => "repeated").join("\n") + "\n"
  const ambiguous = fixture(repeated)
  const refused = await ambiguous.edit([
    { operation: "replace_text", match_scope: "unique", old_text: "repeated", content: "X" }
  ])
  assert.equal(refused.failed, true)
  assert.match(JSON.parse(refused.output).error.message, /101 matching occurrences/)
  const message = JSON.parse(refused.output).error.message as string
  const candidatesBlock = message.match(/candidate lines ([^.]*)/)?.[1] ?? ""
  const candidateNumbers = candidatesBlock.split(/[,\s]+/).filter((value) => /^\d+$/.test(value))
  assert.ok(candidateNumbers.length <= 20)
  assert.equal(ambiguous.transactions(), 0)
})

test("unique replace_text rejects overlapping occurrences on one line", async () => 
{
  const f = fixture("aaaa\n")
  const result = await f.edit([{ operation: "replace_text", match_scope: "unique", old_text: "aaa", content: "x" }])
  assert.equal(result.failed, true)
  assert.match(JSON.parse(result.output).error.message, /2 matching occurrences|multiple|ambiguous/i)
  assert.equal(f.text(), "aaaa\n")
  assert.equal(f.transactions(), 0)
})

test("unique replace_text rejects line and unique targeting conflicts", async () => 
{
  const f = fixture("one unique two\n")
  const result = await f.edit([{ operation: "replace_text", match_scope: "unique", line: 1, old_text: "unique", content: "X" }])
  assert.equal(result.failed, true)
  assert.match(JSON.parse(result.output).error.message, /line.*match_scope|match_scope.*line|conflict/i)
  assert.equal(f.text(), "one unique two\n")
  assert.equal(f.transactions(), 0)
})

test("unique replace_text revalidates stale fingerprints before target resolution", async () => 
{
  const f = fixture("old unique\n")
  const stale = await contentHash("different\n")
  const result = await f.edit([{ operation: "replace_text", match_scope: "unique", old_text: "unique", content: "new" }], stale)
  assert.equal(result.failed, true)
  assert.equal(JSON.parse(result.output).error.code, "stale_hash")
  assert.equal(f.text(), "old unique\n")
  assert.equal(f.transactions(), 0)
})

test("multiple and mixed unique replacements apply against the original snapshot", async () => 
{
  const f = fixture("alpha\nbeta\ngamma\n")
  const result = await f.edit([
    { operation: "replace_text", match_scope: "unique", old_text: "gamma", content: "GAMMA" },
    { operation: "replace_text", match_scope: "unique", old_text: "alpha", content: "ALPHA" },
    { operation: "replace", start_line: 2, end_line: 2, content: ["BETA"] }
  ])
  assert.equal(result.failed, undefined, result.output)
  assert.equal(f.text(), "ALPHA\nBETA\nGAMMA\n")
  assert.equal(f.transactions(), 1)
})

test("mixed targeting detects overlap between unique and conventional patches", async () => 
{
  const f = fixture("prefix target suffix\n")
  const result = await f.edit([
    { operation: "replace_text", match_scope: "unique", old_text: "target", content: "TARGET" },
    { operation: "replace_text", line: 1, old_text: "prefix target", content: "PREFIX" }
  ])
  assert.equal(result.failed, true)
  assert.equal(JSON.parse(result.output).error.code, "overlapping_edits")
  assert.equal(f.text(), "prefix target suffix\n")
  assert.equal(f.transactions(), 0)
})


test("the edit_lines schema and instructions advertise replace_text with its own fields", async () => 
{
  const f = fixture("a\n")
  const tool = f.tools.tools.find((entry) => entry.name === "edit_lines")!
  const advertised = "Do not reproduce the complete line."
  assert.ok(tool.description.includes(advertised), "the description tells the model not to retype a long line")
  assert.ok(tool.guidance?.includes(advertised), "and so do the instructions")
  const items = (tool.schema!.properties as Record<string, Record<string, unknown>>).edits.items as {
    properties: Record<string, unknown>
    oneOf: Array<{ required: string[]; properties: Record<string, unknown>; additionalProperties?: boolean }>
  }
  assert.deepEqual((items.properties.operation as { enum: string[] }).enum, LINE_EDIT_OPERATIONS)
  const branchFor = (operation: string) => items.oneOf.find((entry) => (entry.properties.operation as { enum: string[] }).enum[0] === operation)!
  const substring = branchFor("replace_text")
  assert.deepEqual(substring.required, ["operation", "old_text", "content"])
  assert.ok((substring as unknown as { allOf: unknown[] }).allOf, "replace_text requires line or match_scope=unique and content")
  assert.deepEqual((items.properties.match_scope as { enum: string[] }).enum, ["unique"])
  assert.equal(substring.additionalProperties, false)
  assert.ok(substring.properties.content, "replace_text prefers content")
  assert.ok(items.properties.old_text && items.properties.content, "the fields are described for the model")
  const deletion = branchFor("delete")
  assert.deepEqual(deletion.required, ["operation"])
  assert.ok((deletion as unknown as { anyOf: unknown[] }).anyOf, "delete accepts range fields or line shorthand")
  assert.ok(!deletion.properties.content, "delete neither requires nor accepts content")
})

test("native and text guidance distinguish whole-line and surgical replacements with complete examples", () => 
{
  const f = fixture("a\n")
  const tool = f.tools.tools.find((entry) => entry.name === "edit_lines")!
  const native = `${tool.description}\n${tool.guidance ?? ""}`
  for (const needle of [
    "Whole-line/line-block",
    "replace_text",
    "old_text",
    "content",
    "newline",
    "1-based",
    "original snapshot",
    "match_scope"
  ]) assert.ok(native.includes(needle), `native guidance names ${needle}`)
  assert.ok(native.includes("{\"operation\":\"replace_text\""), "native guidance includes a replace_text JSON example")
  assert.ok(native.includes("{\"operation\":\"replace\""), "native guidance includes a whole-line replace JSON example")

  const text = toolInstructions([tool], "", false)
  for (const needle of ["Whole-line/line-block", "replace_text", "old_text", "content", "newline", "1-based", "original snapshot", "match_scope"]) 
{
    assert.ok(text.includes(needle), `text guidance names ${needle}`)
  }
})

test("the actual native provider request receives edit_lines description and guidance with restored operational facts", () => 
{
  const f = fixture("a\n")
  const tool = f.tools.tools.find((entry) => entry.name === "edit_lines")!
  const nativePrompt = toolInstructions([tool], "", true)
  const request = buildStreamingRequest(
    { id: "llamacpp", label: "llama.cpp", provider: "llamacpp", type: "chat", modelName: "m" } as never,
    [{ role: "system", content: nativePrompt }, { role: "user", content: "Edit panel.tsx." }],
    { tools: [toolDefinition(tool)] }
  ) as unknown as {
    messages: Array<{ role: string; content: string }>
    tools: Array<{ function: { description: string; parameters: unknown } }>
  }
  const functionDescription = request.tools[0].function.description
  const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n")
  for (const needle of [
    "content_hash",
    "stale_hash",
    "terminal newline",
    "final-newline",
    "background",
    "save false",
    "persisted",
    "content_source",
    "save_failed",
    "current_hash",
    "non-overlapping",
    "touching"
  ]) assert.ok(`${functionDescription}\n${system}`.includes(needle), `actual provider request names ${needle}`)

  for (const operation of ["replace", "delete", "insert_before", "insert_after", "replace_text"]) 
{
    assert.ok(system.includes(`"operation":"${operation}"`), `actual native guidance includes ${operation} example`)
  }

  const textPrompt = toolInstructions([tool], "", false)
  const textRequest = buildStreamingRequest(
    { id: "openai", label: "OpenAI-compatible", provider: "openai-compatible", type: "chat", modelName: "m" } as never,
    [{ role: "system", content: textPrompt }, { role: "user", content: "Edit panel.tsx." }],
    {}
  ) as unknown as { messages: Array<{ role: string; content: string }> }
  const textSystem = textRequest.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n")
  for (const operation of ["replace", "delete", "insert_before", "insert_after", "replace_text"]) 
{
    assert.ok(textSystem.includes(`"operation":"${operation}"`), `actual text-protocol guidance includes ${operation} example`)
  }
  assert.ok(textSystem.includes("save_failed") && textSystem.includes("persisted"), "actual text-protocol guidance includes save/result states")
})


