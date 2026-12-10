/**
 * The registered-tool inventory is recorded for every reply, not only when a selected tool is missing from the
 * outgoing definitions. These tests run on a scratch project under the temporary directory; no database is deleted
 * and no sidecar is touched.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { RegisteredToolInventory } from "../../extension/chat/registered-tools"
import { recordToolResult } from "../../extension/chat/tool-evidence"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import { canRetrieveThrough, guidanceFor, staleHashGuidance } from "../../extension/tools/response-guidance"
import { workspaceTools } from "../../extension/tools/workspace"

const named = (names: readonly string[]) => names.map((name) => ({ name }))

const lookupAnswer = async (tools: ReturnType<typeof workspaceTools>, file: string) =>
  JSON.parse((await tools.run({ name: "twinny_evidence_lookup", args: { path: file } })).output) as Record<string, unknown>

test("a reply records the tools it actually sends; a later reply replaces that inventory even when nothing was missing", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "registered-tools-"))
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  fs.writeFileSync(path.join(root, "src", "known.ts"), "one\ntwo\nthree\n")
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "registered-tools", writer: "registered-tools" }
  await repository.initialize()
  await repository.getList(scope)

  // The inventory ChatClient holds, read lazily by the tool that answers.
  const inventory = new RegisteredToolInventory()
  const tools = workspaceTools(root, [], { todos: { repository, scope, onChanged: () => undefined, options: { registeredTools: () => inventory.tools } } })

  try 
{
    const firstSet = inventory.register(named(["read_file", "query_evidence"]))
    assert.deepEqual(firstSet, ["read_file", "query_evidence"], "the reply records its own outgoing set")

    const read = { name: "read_file", args: { path: "src/known.ts" } }
    const recorded = await recordToolResult({ repository, scope }, read, await tools.run(read), { invocationId: "registered-tools-1" })

    const first = await lookupAnswer(tools, "src/known.ts")
    assert.equal(first.retrievable_through, "query_evidence", "the lookup names a tool this reply registered")

    // Reply 2 sends exactly what it selected, so nothing is missing from its own set. The old code recorded
    // nothing here and the inventory still held reply 1's tools; the answer must come from this reply's set.
    const secondSet = inventory.register(named(["edit_lines", "grep"]))
    assert.deepEqual(secondSet, ["edit_lines", "grep"], "the previous reply's inventory is not carried over")
    assert.equal(canRetrieveThrough(inventory.tools), false, "this reply has no tool that can serve stored content")

    const second = await lookupAnswer(tools, "src/known.ts")
    assert.ok(second.recorded_observations !== undefined, "the observation the earlier reply recorded is still reported")
    assert.equal(second.retrievable_through, undefined, "a tool from an earlier reply is not named for this one")
    assert.ok(!JSON.stringify(second).includes("query_evidence"), "no unregistered tool is recommended")

    const refusal = staleHashGuidance(inventory.tools, (recorded as { id: string }).id)
    assert.ok(!refusal.includes("query_evidence"), "the refusal this reply writes cannot recommend a tool it does not have")
    assert.match(refusal, /a fresh authorized read is required/)

    const trimmed = guidanceFor({
      trigger: "read_file was cut to fit the model's context",
      execution: "executed",
      retained: "prefix",
      coverage: { runs: [{ fromLine: 1, toLine: 3 }], gaps: [] },
      freshness: "historical",
      registeredTools: inventory.tools,
      action: "retrieve"
    })
    assert.ok(!trimmed.includes("query_evidence"), "retrieval is not advertised for a tool this reply does not register")

    // A reply that registers retrieval again names it: the inventory is the current reply's, not the last one that had it.
    inventory.register(named(["read_file", "query_evidence"]))
    const third = await lookupAnswer(tools, "src/known.ts")
    assert.equal(third.retrievable_through, "query_evidence")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
