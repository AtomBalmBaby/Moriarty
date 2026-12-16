/**
 * The chat's read-only tools: reading a call out of a streaming reply,
 * never showing the call itself, keeping every tool inside the workspace,
 * and the loop feeding results back until the model answers.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import type { AuthorizationSnapshot, ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import { SelectionDeduper, selectionSignature } from "../../common/messaging/selection"
import { replyParts } from "../../common/reply-parts"
import { hierarchicalToolActivity, toolActivityDescription } from "../../common/tool-activity"
import { ToolStepView } from "../../common/types"
import { isRecordableToolResult, recordToolResult, toolObservationInput } from "../../extension/chat/tool-evidence"
import { ToolSteps } from "../../extension/chat/tool-steps"
import { ManagedExecutionEngine, ManagedSessionBusyError } from "../../extension/command/managed-execution"
import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { WebviewPayloadDiagnostics } from "../../extension/messaging/payload-diagnostics"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import { type AbePolicy,parseAbeDocument } from "../../extension/tools/abe"
import { normalizeDeclaredArguments, prepareTargetedArgumentRepair, recoverEncodedArgument, ToolArgumentError } from "../../extension/tools/arguments"
import { fitResult } from "../../extension/tools/budget"
import { CommandCapture } from "../../extension/tools/command-evidence"
import { planReplacement } from "../../extension/tools/edit"
import { fingerprintContent } from "../../extension/tools/fingerprint"
import { patchedText, planLineEdits } from "../../extension/tools/line-edit"
import { toolModeFor, withTools } from "../../extension/tools/loop"
import { displayableLength, findToolCall, nameArguments, normalizeToolArgumentsForName, parseLenientJson, repairJson } from "../../extension/tools/protocol"
import { WorkspaceView } from "../../extension/tools/view"
import { CommandSink, EditOutcome, EditSink, IndexRefreshOutcome, workspaceTools } from "../../extension/tools/workspace"

test("friendly tool activity descriptions are centralized and argument-aware", () => 
{
  assert.equal(
    toolActivityDescription("read_file", { path: "src/example.ts" }, "preparation"),
    "Preparing file read: src/example.ts"
  )
  assert.equal(
    toolActivityDescription("edit_lines", { path: "src/example.ts" }, "execution"),
    "Editing src/example.ts"
  )
  assert.equal(
    toolActivityDescription("bash", { expression: 'bash.run({"command":"npm test"})' }, "execution"),
    "bash.run · npm test"
  )
  assert.equal(
    toolActivityDescription("custom__weather", {}, "preparation"),
    "Preparing custom weather"
  )
  assert.equal(hierarchicalToolActivity("bash", 'bash.execution("exec-1").output.grep({"literal":"moriarty"})'), 'bash.output.grep · moriarty')
  assert.equal(hierarchicalToolActivity("bash", 'bash.output.seek({"executionId":"exec-1","offset":5000,"origin":"SEEK_SET"})'), 'bash.output.seek · 5000 bytes from SEEK_SET')
  assert.equal(hierarchicalToolActivity("git", 'git.merge("week51")'), 'git.merge · week51')
  assert.equal(hierarchicalToolActivity("bash", "bash.man()"), 'bash.man · Bash instructions')
  assert.equal(hierarchicalToolActivity("bash", 'bash.status("exec-1")', { command: "npm run build", state: "running", durationMs: 12000 }), 'bash.status · npm run build · running (12s)')
  assert.equal(hierarchicalToolActivity("bash", 'bash.wait(["exec-1"])', { command: "npm run test:sqlite", state: "running", durationMs: 45000, waitResultState: "wait_timeout" }), 'bash.wait · npm run test:sqlite · waiting (45s)')
  assert.equal(hierarchicalToolActivity("bash", 'bash.status("exec-1")', { command: "npm run build", state: "exited", exitCode: 0, durationMs: 23000 }), 'bash.status · npm run build · exit 0 (23s)')
  assert.equal(hierarchicalToolActivity("bash", 'bash.cancel("exec-1")', { command: "npm run lint", state: "cancelled" }), 'bash.cancel · npm run lint · cancelled')
})

test("schema-aware argument normalization decodes arrays and objects without changing strings", () => 
{
  const parameters = [
    { name: "ids", type: "array" as const, schema: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } },
    { name: "cursor", type: "object" as const, schema: { type: "object", properties: { stdout: { type: "integer", minimum: 0 } }, additionalProperties: false } },
    { name: "content", type: "string" as const }
  ]
  assert.deepStrictEqual(
    normalizeDeclaredArguments("test_tool", parameters, {
      ids: "[\"execution-1\",\"execution-2\"]",
      cursor: "{\"stdout\":12}",
      content: "const source = \"[not an array]\";"
    }),
    {
      ids: ["execution-1", "execution-2"],
      cursor: { stdout: 12 },
      content: "const source = \"[not an array]\";"
    }
  )

  assert.throws(
    () => normalizeDeclaredArguments("test_tool", parameters, { ids: "[]", cursor: "{}", content: "ok" }),
    (error: unknown) => error instanceof ToolArgumentError &&
      (error.detail.code === "invalid_argument_type" || error.detail.code === "malformed_arguments") &&
      error.detail.required_argument === "ids"
  )
  assert.throws(
    () => normalizeDeclaredArguments("test_tool", parameters, { ids: "[\"execution-1\"]", cursor: "{\"unexpected\":1}", content: "ok" }),
    (error: unknown) => error instanceof ToolArgumentError &&
      error.detail.code === "invalid_argument_type" &&
      error.detail.required_argument === "cursor.unexpected"
  )
  assert.throws(
    () => normalizeDeclaredArguments("test_tool", parameters, { ids: "[42]", content: "ok" }),
    (error: unknown) => error instanceof ToolArgumentError &&
      error.detail.code === "invalid_argument_type" &&
      error.detail.required_argument === "ids[0]"
  )
  assert.throws(
    () => normalizeDeclaredArguments("test_tool", parameters, { ids: "[\"execution-1\"]", cursor: "{", content: "ok" }),
    (error: unknown) => error instanceof ToolArgumentError &&
      error.detail.code === "malformed_arguments" &&
      error.detail.required_argument === "cursor"
  )
  assert.throws(
    () => normalizeDeclaredArguments("test_tool", parameters, { cursor: "{}" }),
    (error: unknown) => error instanceof ToolArgumentError &&
      error.detail.code === "missing_argument" &&
      error.detail.required_argument === "ids"
  )
})

test("malformed nested edit arrays recover only when one schema-valid interpretation exists", () => 
{
  const schema = {
    type: "array",
    minItems: 1,
    items: {
      type: "object",
      required: ["operation", "line", "old_text", "content"],
      properties: {
        operation: { type: "string", enum: ["replace_text"] },
        line: { type: "integer", minimum: 1 },
        old_text: { type: "string", minLength: 1 },
        content: { type: "string" }
      },
      additionalProperties: false
    }
  }
  const malformed = "[{\"operation\":\"replace_text\",\"line\":2,\"old_text\":\"old\",\"content\":\"const value = \"bad\";\" trailing}]"
  const recovery = recoverEncodedArgument("edit_lines", "edits", malformed, schema)
  assert.equal(recovery.recovered, false)
  if (!recovery.recovered) 
{
    assert.ok(recovery.location.position > 0)
    assert.ok(recovery.excerpt.length < 180)
  }

  const quoted = "[{\"operation\":\"replace_text\",\"line\":2,\"old_text\":\"old\",\"content\":\"const value = \"bad\";\"}]"
  const recovered = recoverEncodedArgument("edit_lines", "edits", quoted, schema)
  assert.equal(recovered.recovered, true)
  if (recovered.recovered) 
{
    const value = recovered.value as { content: string }[]
    assert.equal(value[0].content, "const value = \"bad\";")
  }

  assert.deepEqual(
    recoverEncodedArgument("edit_lines", "edits", "\"[[\\\"double\\\",\\\"serialized\\\"]]\"", { type: "array", items: { type: "array", items: { type: "string" } } }),
    { recovered: true, value: [["double", "serialized"]], encoding: "json", repairs: [] }
  )

  const trailing = "[{\"operation\":\"replace_text\",\"line\":2,\"old_text\":\"old\",\"content\":\"B\",}]"
  const trailingRecovery = recoverEncodedArgument("edit_lines", "edits", trailing, schema)
  assert.equal(trailingRecovery.recovered, true)
})

test("targeted argument repair reconstructs one field and revalidates the complete invocation", () => 
{
  const parameters = [
    { name: "edits", type: "array" as const, schema: { type: "array", minItems: 1, items: { type: "object", required: ["operation"], properties: { operation: { type: "string", enum: ["replace_text"] } }, additionalProperties: false } } }
  ]
  const original = { edits: "[{\"operation\":\"replace_text\"" }
  const repaired = prepareTargetedArgumentRepair(
    original,
    { observationId: "12aac5fa-9612-48c8-b3fd-65468b47b574", tool: "edit_lines", argument: "edits", replacement: "[{\"operation\":\"replace_text\"}]" },
    parameters,
    { type: "object", properties: { edits: parameters[0].schema }, required: ["edits"] }
  )
  assert.ok("repaired" in repaired)
  if ("repaired" in repaired) assert.equal(Array.isArray(repaired.repaired.edits), true)
})

test("ABE native arguments reach the same schema-aware array normalization", () => 
{
  const policy: AbePolicy = { enabled: true, preferred: "square", accepted: ["square"] }
  const parsed = parseAbeDocument(
    "{\"execution_ids\":⟦[\"execution-1\"]⟧,\"condition\":\"one\"}",
    policy
  )
  assert.ok("value" in parsed)
  const normalized = normalizeDeclaredArguments(
    "run_command_wait",
    [
      { name: "execution_ids", type: "array", schema: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } },
      { name: "condition", type: "string", optional: true, schema: { type: "string", enum: ["one", "any", "all"] } }
    ],
    parsed.value as Record<string, unknown>
  )
  assert.deepStrictEqual(normalized, { execution_ids: ["execution-1"], condition: "one" })
})

test("reads the JSON form as soon as its object closes, and not before", () => 
{
  const text = "Let me look.\n<tool_call>\n{\"name\": \"grep\", \"arguments\": {\"pattern\": \"foo\"}}\n</tool_call>"
  const objectEnd = text.indexOf("}}") + 2
  assert.strictEqual(findToolCall(text.slice(0, objectEnd - 1)), undefined, "the object is still open")
  // Complete at the object's end: the stream can stop there, without the closing tag.
  const early = findToolCall(text.slice(0, objectEnd))
  assert.deepStrictEqual(early?.call, { name: "grep", args: { pattern: "foo" } })
  assert.deepStrictEqual([early?.end, early?.unclosed], [objectEnd, "</tool_call>"])
  const found = findToolCall(text)
  assert.deepStrictEqual(found?.call, { name: "grep", args: { pattern: "foo" } })
  assert.strictEqual(found?.start, "Let me look.\n".length)
  assert.deepStrictEqual([found?.end, found?.unclosed], [text.length, undefined])
})

test("a call's arguments may quote the closing marker without ending the call", () => 
{
  const content = "# Demo\n\n```js\nconsole.log(1)\n```\n\nSee </tool_call> and {braces}.\n"
  for (const [open, close] of [["```tool\n", "\n```"], ["<tool_call>\n", "\n</tool_call>"]]) 
{
    const text = `${open}${JSON.stringify({ name: "create_file", arguments: { path: "README.md", content } })}${close}`
    const found = findToolCall(text)
    assert.deepStrictEqual(found?.call, { name: "create_file", args: { path: "README.md", content } }, open)
    assert.strictEqual(found?.end, text.length)
  }
  // Cut off mid-string at the end of the reply: an error the model can act on, not a half-read call.
  const cut = "```tool\n{\"name\": \"create_file\", \"arguments\": {\"content\": \"abc"
  assert.strictEqual(findToolCall(cut), undefined)
  assert.match(findToolCall(cut, true)?.error ?? "", /cut off/)
})

test("reads Qwen's function form, wrapped or bare, and an unclosed one at the end", () => 
{
  const qwen = "<tool_call>\n<function=read_file>\n<parameter=path>\nsrc/a.ts\n</parameter>\n<parameter=start_line>\n10\n</parameter>\n</function>\n</tool_call>"
  assert.deepStrictEqual(findToolCall(qwen)?.call, {
    name: "read_file",
    args: { path: "src/a.ts", start_line: "10" }
  })
  const bare = "<function=list_dir>\n</function>"
  assert.deepStrictEqual(findToolCall(bare)?.call, { name: "list_dir", args: {} })
  const unclosed = "<function=find_symbol>\n<parameter=name>\nChat\n</parameter>\n"
  assert.strictEqual(findToolCall(unclosed), undefined, "the function form has no end of its own to read")
  assert.deepStrictEqual(findToolCall(unclosed, true)?.call, { name: "find_symbol", args: { name: "Chat" } })
  const stringArgs = "<tool_call>\n{\"name\": \"find_symbol\", \"arguments\": \"{\\\"name\\\": \\\"Chat\\\"}\"}"
  assert.deepStrictEqual(findToolCall(stringArgs)?.call, { name: "find_symbol", args: { name: "Chat" } })
})

test("reads the fenced form, and bare JSON only when it ends the reply with arguments", () => 
{
  const fenced = "Checking.\n```tool\n{\"name\": \"list_dir\", \"arguments\": {\"path\": \"src\"}}\n```\n"
  assert.deepStrictEqual(findToolCall(fenced)?.call, { name: "list_dir", args: { path: "src" } })
  assert.strictEqual(findToolCall("```typescript\nconst a = 1\n```"), undefined)

  const bare = "Let me search.\n\n{\"name\": \"grep\", \"arguments\": {\"pattern\": \"a}b\"}}\n"
  assert.strictEqual(findToolCall(bare), undefined, "not while streaming")
  const found = findToolCall(bare, true)
  assert.deepStrictEqual(found?.call, { name: "grep", args: { pattern: "a}b" } })
  assert.strictEqual(found?.start, "Let me search.\n\n".length)
  assert.strictEqual(findToolCall("{\"name\": \"moriarty\", \"version\": \"4.2.10\"}", true), undefined)
  assert.strictEqual(findToolCall("{\"name\": \"grep\", \"arguments\": {}} and more", true), undefined)
})

test("a call that cannot be read says why", () => 
{
  const found = findToolCall("<tool_call>{name: grep}</tool_call>")
  assert.match(found?.error ?? "", /not valid JSON/)
  assert.ok(found?.detail, "with what the parser said")
})

test("JSON written loosely is mended before it is refused", () => 
{
  // A whole file's content with its line breaks and tabs left raw, the way small models write it.
  const raw = "```tool\n{\"name\": \"create_file\", \"arguments\": {\"path\": \"a.ts\", \"content\": \"export const a = 1\n\tconst re = /\\d+/\n\"}}\n```"
  assert.deepStrictEqual(findToolCall(raw)?.call, {
    name: "create_file",
    args: { path: "a.ts", content: "export const a = 1\n\tconst re = /\\d+/\n" }
  })
  assert.deepStrictEqual(findToolCall("```tool\n{name: \"grep\", arguments: {pattern: \"foo\",},}\n```")?.call, {
    name: "grep",
    args: { pattern: "foo" }
  })
  assert.strictEqual(repairJson("{\"a\": \"x\\\"y\", \"b\": [1, 2,]}"), "{\"a\": \"x\\\"y\", \"b\": [1, 2]}", "escaped quotes stay")
  assert.strictEqual(repairJson("{\"a\": \"1,}\"}"), "{\"a\": \"1,}\"}", "nothing inside a string is taken for structure")
  assert.deepStrictEqual(JSON.parse(repairJson("{\"path\": \"C:\\users\\me\", \"e\": \"\\u00e9\"}")), { path: "C:\\users\\me", e: "é" })
  assert.match(findToolCall("```tool\n{\"name\": \"grep\", \"arguments\": {\"pattern\": 'x'}}\n```")?.error ?? "", /not valid JSON/)
})

test("mixed edit_lines ranges default implicit end_line before validation", async () => 
{
  const normalized = normalizeDeclaredArguments(
    "edit_lines",
    [{ name: "edits", type: "array", schema: { type: "array", items: { type: "object" } } }],
    {
      edits: [
        { operation: "replace", start_line: 1, end_line: 2, content: ["ONE"] },
        { operation: "replace", start_line: 4, content: ["FOUR", "FIVE"] },
        { operation: "delete", start_line: 3 }
      ]
    }
  )
  assert.deepStrictEqual(normalized.edits, [
    { operation: "replace", start_line: 1, end_line: 2, content: ["ONE"] },
    { operation: "replace", start_line: 4, end_line: 4, content: ["FOUR", "FIVE"] },
    { operation: "delete", start_line: 3, end_line: 3 }
  ])

  const encoded = normalizeDeclaredArguments(
    "edit_lines",
    [{ name: "edits", type: "array", schema: { type: "array", items: { type: "object" } } }],
    {
      edits: JSON.stringify([
      { operation: "replace", start_line: 1, end_line: 1, content: ["ONE"] },
      { operation: "replace", start_line: 3, content: ["THREE", "extra"] },
      { operation: "delete", start_line: 2 }
    ])
    }
  )
  assert.deepStrictEqual(encoded.edits, [
    { operation: "replace", start_line: 1, end_line: 1, content: ["ONE"] },
    { operation: "replace", start_line: 3, end_line: 3, content: ["THREE", "extra"] },
    { operation: "delete", start_line: 2, end_line: 2 }
  ])
})

test("schema-aware native dispatch and planning rewrites only edit_lines path quotes", async () => 
{
  const normalized = normalizeToolArgumentsForName("edit_lines", { "path\"": "src/a.ts", edits: [] })
  assert.deepStrictEqual(normalized, { args: { path: "src/a.ts", edits: [] } })
  assert.deepStrictEqual(normalizeToolArgumentsForName("grep", { "path\"": "literal" }), { args: { "path\"": "literal" } })
  assert.ok("error" in normalizeToolArgumentsForName("edit_lines", { path: "a.ts", "path\"": "b.ts", edits: [] }))

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-native-path-key-"))
  fs.mkdirSync(path.join(root, "src"))
  fs.writeFileSync(path.join(root, "src", "a.ts"), "a\n")
  let text = "a\n"
  const hashValue = await fingerprintContent(text)
  const edits: EditSink = {
    mode: "apply",
    read: async () => text,
    edit: async () => ({ ok: true, message: "legacy" }),
    create: async () => ({ ok: true, message: "created" }),
    editLines: async (_file, request) => 
{
      text = patchedText(text, await planLineEdits(text, request))
      return { ok: true, message: "planned", contentHash: await fingerprintContent(text), persisted: false }
    }
  }
  const { client } = scripted([
    { calls: [{ id: "native-path", name: "edit_lines", arguments: JSON.stringify({ "path\"": "src/a.ts", expected_hash: hashValue, edits: [{ operation: "replace", line: 1, content: ["B"] }] }) }] },
    "Done."
  ])
  await collect(withTools(client, workspaceTools(root, [], { edits, git: false, instructions: false }), { mode: "native", maxSteps: 2 }).chat({
    model: "m",
    messages: [{ role: "user", content: "Edit the file." }]
  }))
  assert.equal(text, "B\n")
  const conflictHash = await fingerprintContent(text)
  const conflictScript = scripted([
    { calls: [{ id: "native-conflict", name: "edit_lines", arguments: JSON.stringify({ path: "src/a.ts", "path\"": "src/a.ts", expected_hash: conflictHash, edits: [{ operation: "replace", line: 1, content: ["C"] }] }) }] },
    "Done."
  ])
  await collect(withTools(conflictScript.client, workspaceTools(root, [], { edits, git: false, instructions: false }), { mode: "native", maxSteps: 2 }).chat({
    model: "m",
    messages: [{ role: "user", content: "Do not conflict." }]
  }))
  assert.equal(text, "B\n")
  fs.rmSync(root, { recursive: true, force: true })
})

test("native edit_lines rejects duplicate keys and lenient repairable malformed arguments before dispatch", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-native-strict-args-"))
  fs.mkdirSync(path.join(root, "src"))
  fs.writeFileSync(path.join(root, "src", "a.ts"), "a\n")
  let text = "a\n"
  let sinkCalls = 0
  const hashValue = await fingerprintContent(text)
  const edits: EditSink = {
    mode: "apply",
    read: async () => text,
    edit: async () => ({ ok: true, message: "legacy" }),
    create: async () => ({ ok: true, message: "created" }),
    editLines: async (_file, request) => 
{
      sinkCalls++
      text = patchedText(text, await planLineEdits(text, request))
      return { ok: true, message: "applied", contentHash: await fingerprintContent(text), persisted: true }
    }
  }
  const tools = workspaceTools(root, [], { edits, git: false, instructions: false })
  const duplicate = `{ "path":"src/a.ts","expected_hash":"${hashValue}","edits":[{"operation":"replace","line":1,"content":["B"],"content":["C"]}] }`
  const loose = `{path:"src/a.ts",expected_hash:"${hashValue}",edits:[{operation:"replace",line:1,content:["B"]}]}`
  for (const argumentsText of [duplicate, loose]) 
{
    const script = scripted([
      { calls: [{ id: "native-rejected", name: "edit_lines", arguments: argumentsText }] },
      "Done."
    ])
    await collect(withTools(script.client, tools, { mode: "native", maxSteps: 2 }).chat({
      model: "m",
      messages: [{ role: "user", content: "Reject malformed arguments." }]
    }))
  }
  assert.equal(sinkCalls, 0)
  assert.equal(text, "a\n")
  fs.rmSync(root, { recursive: true, force: true })
})

test("standard JSON, decoded property names and duplicate keys remain distinct", () => 
{
  assert.deepStrictEqual(parseLenientJson("{\"a\":\"\",\"b\":\"\\\"\\\\\",\"nested\":{\"x\":1},\"regex\":\"/\\\\d+/u\",\"unicode\":\"😀𠜎\"}"), {
    value: { a: "", b: "\"\\", nested: { x: 1 }, regex: "/\\d+/u", unicode: "😀𠜎" }
  })
  assert.deepStrictEqual(parseLenientJson("{\"path\\\"\":\"src/a.ts\",\"edits\":[{\"operation\":\"replace\",\"line\":1,\"content\":[\"x\"]}]}"), {
    value: { "path\"": "src/a.ts", edits: [{ operation: "replace", line: 1, content: ["x"] }] }
  })
  assert.deepStrictEqual(parseLenientJson("{\"name\":\"edit_lines\",\"arguments\":{\"path\\\"\":\"src/a.ts\",\"edits\":[]}}"), {
    value: { name: "edit_lines", arguments: { "path\"": "src/a.ts", edits: [] } }
  })
  assert.ok(!("error" in parseLenientJson("{\"path\":\"first.ts\",\"path\\\"\":\"second.ts\",\"edits\":[]}")), "generic parsing retains distinct conflicting keys for schema-aware rejection")
  assert.ok("error" in parseLenientJson("{\"outer\":{\"path\":\"a\",\"path\":\"b\"}}"), "nested duplicate keys are refused")
  assert.deepStrictEqual(parseLenientJson("{\"text\":\"literal path\\\\\\\" text and \\\\d+\"}"), {
    value: { text: "literal path\\\" text and \\d+" }
  })
  assert.deepStrictEqual(parseLenientJson("{\"path\"\": \"src/a.ts\"}"), {
    value: { path: "src/a.ts" }
  }, "syntactically malformed extra quote is a separate repair class")
})

test("edit_lines repairs only a unique extra quote on path and rejects duplicate keys", () => 
{
  const repaired = findToolCall("```tool\n" + "{\"name\":\"edit_lines\",\"arguments\":{\"path\"\": \"src/a.ts\",\"expected_hash\":\"xxh64:0000000000000000\",\"edits\":[]}}" + "\n```")
  assert.deepStrictEqual(repaired?.call, {
    name: "edit_lines",
    args: {
      path: "src/a.ts",
      expected_hash: "xxh64:0000000000000000",
      edits: []
    }
  })

  const conflict = findToolCall("```tool\n" + "{\"name\":\"edit_lines\",\"arguments\":{\"path\":\"first.ts\",\"path\"\": \"second.ts\",\"expected_hash\":\"xxh64:0000000000000000\",\"edits\":[]}}" + "\n```")
  assert.match(conflict?.error ?? "", /not valid JSON|Duplicate/)
  const decodedConflict = findToolCall("```tool\n" + "{\"name\":\"edit_lines\",\"arguments\":{\"path\":\"first.ts\",\"path\\\"\":\"second.ts\",\"expected_hash\":\"xxh64:0000000000000000\",\"edits\":[]}}" + "\n```")
  assert.match(decodedConflict?.error ?? "", /valid for the tool|Conflicting property|path/)

  const duplicate = findToolCall("```tool\n" + "{\"name\":\"edit_lines\",\"arguments\":{\"path\":\"a.ts\",\"path\":\"b.ts\",\"expected_hash\":\"xxh64:0000000000000000\",\"edits\":[]}}" + "\n```")
  assert.match(duplicate?.detail ?? "", /Duplicate JSON object key.*path/)
})

test("streamed text calls remain incomplete until a valid JSON boundary closes", () => 
{
  const call = "```tool\n" + JSON.stringify({
    name: "edit_lines",
    arguments: {
      path: "src/a.ts",
      expected_hash: "xxh64:0000000000000000",
      edits: [{ operation: "replace", start_line: 1, end_line: 1, content: ["const s = \"hello\";\\nconst p = \"C:\\\\tmp\\\\x\";"] }]
    }
  }) + "\n```"
  const escapedBoundary = call.indexOf("\\n")
  for (const boundary of [escapedBoundary, escapedBoundary + 1, call.indexOf("\\\\"), call.indexOf("hello")]) 
{
    assert.strictEqual(findToolCall(call.slice(0, boundary), false), undefined, `unexpected complete call at fragment ${boundary}`)
  }
  assert.deepStrictEqual(findToolCall(call)?.call?.name, "edit_lines")
  const args = findToolCall(call)?.call?.args as {
    edits: Array<{ content: string[] }>
  }
  assert.deepStrictEqual(args.edits[0].content[0], "const s = \"hello\";\\nconst p = \"C:\\\\tmp\\\\x\";")
})

test("holds back a tail that may become a call, and nothing else", () => 
{
  assert.strictEqual(displayableLength("The answer is <"), "The answer is ".length)
  assert.strictEqual(displayableLength("See <tool_ca"), "See ".length)
  assert.strictEqual(displayableLength("See <func"), "See ".length)
  assert.strictEqual(displayableLength("See ```to"), "See ".length)
  assert.strictEqual(displayableLength("a < b"), "a < b".length)
  assert.strictEqual(displayableLength("x <tool_call>{}"), 2)
})

const makeWorkspace = () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-tools-"))
  fs.mkdirSync(path.join(root, "src"))
  fs.writeFileSync(path.join(root, ".gitignore"), ".env\nbuild/\n")
  fs.writeFileSync(path.join(root, ".env"), "API_KEY=secret\n")
  fs.mkdirSync(path.join(root, "build"))
  fs.writeFileSync(path.join(root, "build", "out.js"), "export function warm() {}\n")
  fs.writeFileSync(
    path.join(root, "src", "warmer.ts"),
    "export class ModelWarmer {\n  public async warm() {\n    return 1\n  }\n}\n"
  )
  fs.writeFileSync(path.join(root, "src", "main.ts"), "import { ModelWarmer } from './warmer'\nnew ModelWarmer().warm()\n")
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-outside-"))
  fs.writeFileSync(path.join(outside, "private.txt"), "nope\n")
  fs.symlinkSync(outside, path.join(root, "link"))
  return root
}

test("tools find, read and search, and stay inside the workspace", async () => 
{
  const tools = workspaceTools(makeWorkspace())

  const symbol = await tools.run({ name: "find_symbol", args: { name: "ModelWarmer" } })
  assert.strictEqual(symbol.output, "src/warmer.ts:1: export class ModelWarmer {")
  const method = await tools.run({ name: "find_symbol", args: { name: "warm" } })
  assert.strictEqual(method.output, "src/warmer.ts:2: public async warm() {")

  const read = await tools.run({ name: "read_file", args: { path: "./src/warmer.ts", start_line: "2", end_line: "3" } })
  assert.match(read.output, /^src\/warmer.ts \(lines 2–3 of 5\)\ncontent_hash: (?:xxh64:[a-f0-9]{16}|xxh3_128:[a-f0-9]{32}|sha256:[a-f0-9]{64}); total_lines: 5\n2: {3}public async warm\(\) \{\n3: {5}return 1$/)

  const grep = await tools.run({ name: "grep", args: { pattern: "modelwarmer" } })
  assert.strictEqual(
    grep.output,
    "src/main.ts\n1: import { ModelWarmer } from './warmer'\n2: new ModelWarmer().warm()\nsrc/warmer.ts\n1: export class ModelWarmer {\n2-   public async warm() {\n3-     return 1",
    "lowercase ignores case; matches are grouped under their file, with the lines beside them when there are few; build/ is not searched"
  )
  assert.strictEqual(grep.summary, "searched for `modelwarmer` · 3 matches in 2 files")

  const inFile = await tools.run({ name: "grep", args: { pattern: "return", path: "src/warmer.ts" } })
  assert.strictEqual(
    inFile.output,
    "src/warmer.ts\n1- export class ModelWarmer {\n2-   public async warm() {\n3:     return 1\n4-   }\n5- }"
  )

  const listing = await tools.run({ name: "list_dir", args: {} })
  assert.deepStrictEqual(listing.output.split("\n").sort(), [".gitignore", "link", "src/"].sort())

  for (const bad of ["../", "link/private.txt", "/etc/passwd"]) 
{
    const refused = await tools.run({ name: "read_file", args: { path: bad } })
    assert.match(refused.output, /outside the workspace|ignored by \.gitignore|does not exist/, bad)
    assert.doesNotMatch(refused.output, /secret|nope|root:/)
  }
  const ignoredRead = await tools.run({ name: "read_file", args: { path: ".env" } })
  assert.doesNotMatch(ignoredRead.output, /ignored by \.gitignore/)
})

type Reply = string | { text?: string; calls?: ChatChunk["toolCalls"]; refuse?: string }
test("a folder the user granted outside the workspace is read and listed by its own name, and nothing else is", async () => 
{
  const root = makeWorkspace()
  const allowed = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-allowed-"))
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-elsewhere-"))
  const text = "one\n  two\n"
  fs.writeFileSync(path.join(allowed, "notes.md"), text)
  fs.mkdirSync(path.join(allowed, ".git"))
  fs.writeFileSync(path.join(elsewhere, "private.txt"), "nope\n")
  const tools = workspaceTools(new WorkspaceView(root, [], undefined, [], [allowed]))
  const shown = path.resolve(allowed, "notes.md").split(path.sep).join("/")

  const read = await tools.run({ name: "read_file", args: { path: shown } })
  const lines = read.output.split("\n")
  assert.strictEqual(lines[0], `${shown} (lines 1–2 of 2)`, "the header names the granted folder, not a path under the root")
  const token = lines[1].match(/content_hash: ([^;]+); total_lines: 2/)
  assert.ok(token, `the header still carries the fingerprint: ${lines[1]}`)
  assert.strictEqual(token[1], await fingerprintContent(text))
  assert.strictEqual(lines.slice(2).join("\n"), "1: one\n2:   two")

  const granted = path.resolve(allowed).split(path.sep).join("/")
  const listed = await tools.run({ name: "list_dir", args: { path: path.resolve(allowed) } })
  assert.strictEqual(listed.output, "notes.md", ".git is kept out of the listing there as it is anywhere else")
  assert.strictEqual(listed.summary, `listed \`${granted}\` · 1 entry`, "the listing names the granted folder, not a path under the root")

  assert.match(
    (await tools.run({ name: "read_file", args: { path: path.join(elsewhere, "private.txt") } })).output,
    /outside the workspace/,
    "a folder nobody granted is still refused"
  )
  assert.doesNotMatch((await tools.run({ name: "read_file", args: { path: ".env" } })).output, /ignored by \.gitignore/, "explicit ignored reads remain readable")
})


/** A client that replies with the scripted texts in turn, in small chunks, and records what it was sent. */
const scripted = (replies: Reply[]) => 
{
  const requests: ChatRequest[] = []
  const client = {
    id: "scripted",
    chat(request: ChatRequest) 
{
      requests.push(structuredClone(request))
      const next = replies.shift() ?? ""
      const reply = typeof next === "string" ? { text: next } : next
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        if (reply.refuse) throw new Error(reply.refuse)
        const text = reply.text ?? ""
        for (let i = 0; i < text.length; i += 7) yield { content: text.slice(i, i + 7) }
        if (reply.calls) yield { content: "", toolCalls: reply.calls, finishReason: "stop" }
      })()
    }
  } as unknown as InferenceClient
  return { client, requests }
}

const collect = async (stream: AsyncIterable<ChatChunk>) => 
{
  let text = ""
  for await (const chunk of stream) text += chunk.content
  return text
}

test("the loop runs a call, sends the result back and shows only prose, steps and the answer", async () => 
{
  const { client, requests } = scripted([
    "Looking.\n<tool_call>\n{\"name\": \"find_symbol\", \"arguments\": {\"name\": \"ModelWarmer\"}}\n</tool_call>\nIGNORED",
    "It is defined in src/warmer.ts:1."
  ])
  const shown = await collect(
    withTools(client, workspaceTools(makeWorkspace())).chat({
      model: "m",
      messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Where is ModelWarmer?" }]
    })
  )
  assert.strictEqual(shown, "Looking.\n\n> looked up `ModelWarmer` · 1 definition\n\nIt is defined in src/warmer.ts:1.")
  assert.strictEqual(requests.length, 2)
  const system = requests[0].messages[0].content as string
  assert.match(system, /^Be brief\.\n\nYou can work in the user's workspace with tools\./)
  assert.match(system, /The workspace root contains: src\/, \.gitignore, link/)
  const [, , assistant, result] = requests[1].messages
  assert.doesNotMatch(assistant.content as string, /IGNORED/)
  assert.strictEqual(result.content, "<tool_result name=\"find_symbol\">\nsrc/warmer.ts:1: export class ModelWarmer {\n</tool_result>")
})

test("after the last step the model is told to answer, and a stray call is not run", async () => 
{
  const call = "<tool_call>{\"name\": \"list_dir\", \"arguments\": {}}</tool_call>"
  const { client, requests } = scripted([call, call, "Done."])
  const shown = await collect(
    withTools(client, workspaceTools(makeWorkspace()), { maxSteps: 2 }).chat({
      model: "m",
      messages: [{ role: "user", content: "Look around." }]
    })
  )
  assert.strictEqual(requests.length, 3)
  assert.match(requests[2].messages.at(-1)?.content as string, /out of tool calls/)
  assert.ok(shown.endsWith("Done."))
})

test("native calls go out as tools and come back as tool messages; the last request offers none", async () => 
{
  const { client, requests } = scripted([
    {
      calls: [
        { id: "a", name: "find_symbol", arguments: "{\"name\":\"ModelWarmer\"}" },
        { id: "b", name: "read_file", arguments: "{\"path\":\"src/warmer.ts\",\"end_line\":1}" }
      ]
    },
    { calls: [{ id: "c", name: "grep", arguments: "not json" }] },
    "In src/warmer.ts:1."
  ])
  const steps: string[] = []
  const shown = await collect(
    withTools(client, workspaceTools(makeWorkspace()), {
      mode: "native",
      maxSteps: 2,
      onStep: (step) => steps.push(`${step.mode}:${step.name}`)
    }).chat({ model: "m", messages: [{ role: "user", content: "Where is ModelWarmer?" }] })
  )
  assert.deepStrictEqual(steps, ["native:find_symbol", "native:read_file", "native:grep"])
  assert.strictEqual(
    shown,
    "> looked up `ModelWarmer` · 1 definition\n\n> read `src/warmer.ts:1–1`\n\n> tool call not understood · the arguments were not valid JSON\n\nIn src/warmer.ts:1."
  )
  assert.deepStrictEqual(requests[0].tools?.map((t) => t.name), ["list_dir", "find_files", "read_file", "grep", "find_symbol", "repair_tool_call"])
  assert.doesNotMatch(requests[0].messages[0].content as string, /```tool/)
  const second = requests[1].messages
  assert.deepStrictEqual(
    second.slice(2).map((m) => [m.role, (m as { tool_call_id?: string }).tool_call_id]),
    [["assistant", undefined], ["tool", "a"], ["tool", "b"]]
  )
  assert.strictEqual(second[2].content, "", "assistant tool-call messages use an empty string so OpenAI-compatible servers do not receive null")
  assert.strictEqual(requests[2].tools, undefined)
})

test("a server that refuses tools gets the text protocol instead", async () => 
{
  const { client, requests } = scripted([
    { refuse: "registry.ollama.ai/library/tiny does not support tools" },
    "```tool\n{\"name\": \"list_dir\", \"arguments\": {}}\n```",
    "Three entries."
  ])
  const fellBack: string[] = []
  const shown = await collect(
    withTools(client, workspaceTools(makeWorkspace()), {
      mode: "native",
      onFallback: (reason) => fellBack.push(reason)
    }).chat({ model: "m", messages: [{ role: "user", content: "What is here?" }] })
  )
  assert.strictEqual(fellBack.length, 1)
  assert.strictEqual(requests[1].tools, undefined)
  assert.match(requests[1].messages[0].content as string, /```tool/)
  assert.strictEqual(shown, "> listed the workspace root · 3 entries\n\nThree entries.")
})

test("llama.cpp tool grammar errors retry with the text protocol", async () => 
{
  const { client, requests } = scripted([
    { refuse: "llama.cpp returned an error. 400 Failed to initialize samplers: failed to parse grammar | 400" },
    "```tool\n{\"name\": \"list_dir\", \"arguments\": {}}\n```",
    "Three entries."
  ])
  const fallbacks: string[] = []
  const shown = await collect(withTools(client, workspaceTools(makeWorkspace()), {
    mode: "native",
    onFallback: (reason) => fallbacks.push(reason)
  }).chat({ model: "m", messages: [{ role: "user", content: "What is here?" }] }))
  assert.strictEqual(fallbacks.length, 1)
  assert.match(fallbacks[0], /failed to parse grammar/i)
  assert.strictEqual(requests[1].tools, undefined)
  assert.match(requests[1].messages[0].content as string, /```tool/)
  assert.strictEqual(shown, "> listed the workspace root · 3 entries\n\nThree entries.")
})

test("in native mode a call written as text still runs, and goes back as a native call", async () => 
{
  const { client, requests } = scripted([
    "I'll search.\n<function=grep>\n<parameter=pattern>\nModelWarmer\n</parameter>\n</function>\n</tool_call>",
    "Found it."
  ])
  const shown = await collect(
    withTools(client, workspaceTools(makeWorkspace()), { mode: "native" }).chat({
      model: "m",
      messages: [{ role: "user", content: "Where?" }]
    })
  )
  assert.strictEqual(shown, "I'll search.\n\n> searched for `ModelWarmer` · 3 matches in 2 files\n\nFound it.")
  const [, , assistant, tool] = requests[1].messages as unknown as Array<Record<string, unknown>>
  assert.strictEqual(assistant.content, "I'll search.")
  assert.deepStrictEqual(assistant.tool_calls, [
    { id: "call_text_0", type: "function", function: { name: "grep", arguments: "{\"pattern\":\"ModelWarmer\"}" } }
  ])
  assert.strictEqual(tool.tool_call_id, "call_text_0")
})

test("planReplacement finds text once, tolerates pasted line numbers and indentation, refuses ambiguity", () => 
{
  const file = "class A {\n  run() {\n    return 1\n  }\n  stop() {\n    return 1\n  }\n}\n"
  assert.deepStrictEqual(planReplacement(file, "run() {\n    return 1", "run() {\n    return 2"), {
    startLine: 1,
    endLine: 2,
    original: "  run() {\n    return 1",
    text: "  run() {\n    return 2"
  })
  assert.match(planReplacement(file, "return 1", "return 2") as string, /matches 2 places/)
  const numbered = planReplacement(file, "5:   stop() {\n6:     return 1\n", "5:   stop() {\n6:     return 0\n")
  assert.strictEqual((numbered as { text: string }).text, "  stop() {\n    return 0")
  const unindented = planReplacement(file, "stop() {\nreturn 1\n}", "stop() {\n  return 0\n}")
  assert.deepStrictEqual(unindented, {
    startLine: 4,
    endLine: 6,
    original: "  stop() {\n    return 1\n  }",
    text: "  stop() {\n    return 0\n  }"
  })
  const long = `{\n  "default": 16000,\n  "description": "${"x".repeat(300)}"\n}`
  const clipped = `  "default": 16000,\n  "description": "${"x".repeat(180)}…`
  assert.deepStrictEqual(planReplacement(long, clipped, clipped.replace("16000", "20000")), {
    startLine: 1,
    endLine: 2,
    original: `  "default": 16000,\n  "description": "${"x".repeat(300)}"`,
    text: `  "default": 20000,\n  "description": "${"x".repeat(300)}"`
  })
  assert.match(planReplacement(long, "\"default\": 16000,", `"default": 1,\n"y${"x".repeat(9)}…`) as string, /cut short/)
  assert.match(planReplacement(file, "missing()", "x") as string, /^find is not in the file; read the file again with read_file/)
  assert.match(planReplacement(file, "", "x") as string, /find is empty/)
  assert.match(planReplacement(file, "run()", "run()") as string, /nothing would change/)
  assert.strictEqual(
    (planReplacement("a\r\nb = 1\r\nc", "b = 1", "b = 2") as { text: string }).text,
    "b = 2"
  )
})

test("edit_file plans against the open buffer and hands the change to the sink", async () => 
{
  const root = makeWorkspace()
  const edited: Array<{ file: string; startLine: number; text: string }> = []
  const tools = workspaceTools(root, [], { legacyEditFile: true, edits: {
    mode: "apply",
    read: async (file) => (file.endsWith("warmer.ts") ? "export class ModelWarmer {\n  unsaved() {}\n}\n" : undefined),
    edit: async (file, replacement) => 
{
      edited.push({ file, startLine: replacement.startLine, text: replacement.text })
      return { ok: true, message: "Applied." }
    },
    create: async () => ({ ok: true, message: "Created." })
  } })
  assert.match(tools.tools.find((t) => t.name === "edit_file")?.description ?? "", /applied and saved straight away/)
  const result = await tools.run({
    name: "edit_file",
    args: { path: "src/warmer.ts", find: "unsaved() {}", replace: "saved() {}" }
  })
  assert.strictEqual(result.output, "Applied.")
  assert.strictEqual(result.summary, "edited `src/warmer.ts:2`")
  assert.ok(!result.final)
  assert.deepStrictEqual(edited, [{ file: path.join(root, "src", "warmer.ts"), startLine: 1, text: "  saved() {}" }])

  const miss = await tools.run({ name: "edit_file", args: { path: "src/warmer.ts", find: "public async warm", replace: "x" } })
  assert.match(miss.output, /src\/warmer.ts: find is not in the file/)
  const ignored = await tools.run({ name: "edit_file", args: { path: ".env", find: "API_KEY", replace: "x" } })
  assert.match(ignored.output, /ignored by \.gitignore/)
  assert.strictEqual(edited.length, 1)
  assert.strictEqual(workspaceTools(root).tools.some((t) => t.name === "edit_file"), false)
})

const warmerText = "export class ModelWarmer {\n  public async warm() {\n    return 1\n  }\n}\n"

test("edit_lines reports an index refresh failure as a completed edit and tells the model not to repeat it", async () => 
{
  const root = makeWorkspace()
  const hash = await fingerprintContent(warmerText)
  const reason = "src/warmer.ts: could not be indexed"
  const tools = workspaceTools(root, [], { edits: {
    mode: "apply",
    edit: async () => ({ ok: true, message: "Applied." }),
    editLines: async () => ({ ok: true, message: "Applied.", contentHash: hash, contentSource: "disk", persisted: true, indexRefresh: { status: "failed", reason } }),
    create: async () => ({ ok: true, message: "Created." })
  } })
  const result = await tools.run({ name: "edit_lines", args: { path: "src/warmer.ts", expected_hash: hash, edits: [{ operation: "delete", start_line: 1, end_line: 1 }] } })
  assert.strictEqual(result.failed, undefined, "the change itself is still reported as a success")
  const json = JSON.parse(result.output)
  assert.strictEqual(json.ok, true)
  assert.strictEqual(json.hash, hash)
  assert.strictEqual(json.index_refresh, undefined, "sparse output does not repeat index metadata")
  assert.strictEqual(json.message, undefined, "sparse output has no explanatory prose")
  assert.strictEqual(result.summary, `edited \`src/warmer.ts\` by lines`, "the step line does not claim the index agreed")
  assert.match(result.rawOutput ?? "", /could not be refreshed/, "complete evidence retains the index refresh failure")
})

test("a synced or skipped refresh leaves the edit_lines output unchanged", async () => 
{
  const root = makeWorkspace()
  const hash = await fingerprintContent(warmerText)
  const run = async (indexRefresh?: IndexRefreshOutcome) => workspaceTools(root, [], { edits: {
    mode: "apply",
    edit: async () => ({ ok: true, message: "Applied." }),
    editLines: async () => ({ ok: true, message: "Applied.", contentHash: hash, contentSource: "disk", persisted: true, indexRefresh }),
    create: async () => ({ ok: true, message: "Created." })
  } }).run({ name: "edit_lines", args: { path: "src/warmer.ts", expected_hash: hash, edits: [{ operation: "delete", start_line: 1, end_line: 1 }] } })
  const plain = await run(undefined)
  assert.strictEqual(JSON.parse(plain.output).index_refresh, undefined, "a result with no refresh metadata is already sparse")
  assert.strictEqual((await run({ status: "synced" })).output, plain.output, "synced refresh adds no model-facing output")
  assert.strictEqual((await run({ status: "skipped", reason: "indexing is disabled" })).output, plain.output, "skipped refresh adds no model-facing output")
  assert.strictEqual((await run({ status: "synced" })).summary, plain.summary, "synced refresh adds no UI summary")
  assert.strictEqual((await run({ status: "skipped", reason: "excluded from the index" })).summary, plain.summary, "skipped refresh adds no UI summary")
})
test("edit_file appends the same sentence on a failed refresh", async () => 
{
  const root = makeWorkspace()
  const reason = "src/warmer.ts: the database is busy"
  const tools = workspaceTools(root, [], { legacyEditFile: true, edits: {
    mode: "apply",
    edit: async () => ({ ok: true, message: "Applied.", indexRefresh: { status: "failed", reason } }),
    create: async () => ({ ok: true, message: "Created." })
  } })
  const result = await tools.run({ name: "edit_file", args: { path: "src/warmer.ts", find: "return 1", replace: "return 2" } })
  assert.ok(!result.failed, result.output)
  assert.strictEqual(result.output, `Applied. Saved, but the search index could not be refreshed (${reason}); the edit is complete and must not be repeated. search_workspace may show stale results for this file until the index recovers.`)
  assert.strictEqual(result.summary, "edited `src/warmer.ts:3`")
})

test("the reply's notes keep each call and what it returned for the next turn", async () => 
{
  const { client } = scripted([
    { calls: [{ id: "a", name: "find_symbol", arguments: "{\"name\":\"ModelWarmer\"}" }] },
    "In src/warmer.ts."
  ])
  const notes: Array<string | undefined> = []
  let ended = 0
  await collect(
    withTools(client, workspaceTools(makeWorkspace()), {
      mode: "native",
      onNotes: (text) => notes.push(text),
      onEnd: () => ended++
    }).chat({ model: "m", messages: [{ role: "user", content: "Where?" }] })
  )
  assert.deepStrictEqual(notes, ["find_symbol {\"name\":\"ModelWarmer\"}\nsrc/warmer.ts:1: export class ModelWarmer {"])
  assert.strictEqual(ended, 1)

  const plain: Array<string | undefined> = []
  await collect(
    withTools(scripted(["Hello."]).client, workspaceTools(makeWorkspace()), { onNotes: (text) => plain.push(text) }).chat({
      model: "m",
      messages: [{ role: "user", content: "Hi" }]
    })
  )
  assert.deepStrictEqual(plain, [undefined], "a reply that used no tool has nothing to carry over")
})

test("create_file creates and replaces untracked and existing files inside the workspace", async () => 
{
  const root = makeWorkspace()
  const created: Array<[string, string]> = []
  const tools = workspaceTools(root, [], {
    edits: {
      mode: "apply",
      edit: async () => ({ ok: true, message: "" }),
      create: async (file, content) => 
{
        if (fs.existsSync(file)) 
{
          fs.writeFileSync(file, content)
          return { ok: true, message: "File was not created. Existing file contents have been replaced instead.", createStatus: "replaced" as const }
        }
        created.push([file, content])
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, content)
        return { ok: true, message: "Created." }
      }
    }
  })
  const made = await tools.run({ name: "create_file", args: { path: "src/new/util.ts", content: "export const a = 1\nexport const b = 2\n" } })
  assert.deepStrictEqual([made.output, made.summary, made.final], ["Created.", "created `src/new/util.ts` · 2 lines", undefined])
  assert.deepStrictEqual(created, [[path.join(root, "src", "new", "util.ts"), "export const a = 1\nexport const b = 2\n"]])
  const found = await tools.run({ name: "grep", args: { pattern: "export const b" } })
  assert.strictEqual(found.output, "src/new/util.ts\n1- export const a = 1\n2: export const b = 2", "searches see the new file")

  for (const [bad, why] of [
    ["../escape.ts", /outside the workspace/],
    ["link/sneaky.ts", /outside the workspace/],
    ["build/gen.js", /ignored by \.gitignore/],
    ["src/", /file path is needed/]
  ] as const) 
{
    const refused = await tools.run({ name: "create_file", args: { path: bad, content: "x" } })
    assert.match(refused.output, why, bad)
  }
  assert.strictEqual(created.length, 1)
  const untracked = "src/untracked-create-regression.ts"
  const first = await tools.run({ name: "create_file", args: { path: untracked, content: "export const first = true\n" } })
  assert.match(first.output, /^Created\./)
  assert.strictEqual(fs.readFileSync(path.join(root, untracked), "utf8"), "export const first = true\n")
  const second = await tools.run({ name: "create_file", args: { path: untracked, content: "export const replaced = 2\n" } })
  assert.match(second.output, /File was not created\. Existing file contents have been replaced instead\./)
  assert.strictEqual(fs.readFileSync(path.join(root, untracked), "utf8"), "export const replaced = 2\n")
  const existing = await tools.run({ name: "create_file", args: { path: "src/warmer.ts", content: "export const warm = true\n" } })
  assert.match(existing.output, /File was not created\. Existing file contents have been replaced instead\./)
  assert.strictEqual(fs.readFileSync(path.join(root, "src", "warmer.ts"), "utf8"), "export const warm = true\n")
})

test("create_file prints the hash of the file it made only when the sink gives one", async () => 
{
  const root = makeWorkspace()
  const content = "export const a = 1\nexport const b = 2\n"
  const hash = await fingerprintContent(content)
  const run = (extra: Partial<EditOutcome>) => workspaceTools(root, [], { edits: {
    mode: "apply",
    edit: async () => ({ ok: true, message: "Applied." }),
    create: async () => ({ ok: true, message: "Created.", ...extra })
  } }).run({ name: "create_file", args: { path: "src/new/util.ts", content } })
  const made = await run({ contentHash: hash, contentSource: "disk", persisted: true })
  assert.strictEqual(made.output, JSON.stringify({ ok: true, hash, lines: 2 }))
  assert.strictEqual(made.summary, "created `src/new/util.ts` · 2 lines", "the step line says what happened to the file, not what the index did")
  assert.strictEqual((await run({})).output, JSON.stringify({ ok: true, lines: 2 }), "a create without a read-back hash stays sparse")
})

test("create_file reports a failed index refresh as a completed change and tells the model not to repeat it", async () => 
{
  const root = makeWorkspace()
  const content = "export const a = 1\n"
  const hash = await fingerprintContent(content)
  const reason = "src/new/util.ts: could not be indexed"
  const tools = workspaceTools(root, [], { edits: {
    mode: "apply",
    edit: async () => ({ ok: true, message: "Applied." }),
    create: async () => ({ ok: true, message: "Created.", contentHash: hash, indexRefresh: { status: "failed", reason } })
  } })
  const result = await tools.run({ name: "create_file", args: { path: "src/new/util.ts", content } })
  assert.strictEqual(result.failed, undefined, "the change itself is still reported as a success")
  assert.strictEqual(result.output, JSON.stringify({ ok: true, hash, lines: 1 }))
  assert.strictEqual(result.summary, "created `src/new/util.ts` · 1 line", "the step line does not claim the index agreed")
})

test("a synced or skipped refresh leaves create_file output unchanged", async () => 
{
  const root = makeWorkspace()
  const content = "export const a = 1\n"
  const hash = await fingerprintContent(content)
  const run = async (indexRefresh?: IndexRefreshOutcome) => workspaceTools(root, [], { edits: {
    mode: "apply",
    edit: async () => ({ ok: true, message: "Applied." }),
    create: async () => ({ ok: true, message: "Created.", contentHash: hash, indexRefresh })
  } }).run({ name: "create_file", args: { path: "src/new/util.ts", content } })
  const plain = await run(undefined)
  assert.strictEqual(plain.output, JSON.stringify({ ok: true, hash, lines: 1 }), "nothing to say about the index, so no sentence")
  assert.deepStrictEqual(await run({ status: "synced" }), plain)
  assert.deepStrictEqual(await run({ status: "skipped", reason: "excluded from the index" }), plain)
  assert.strictEqual((await run({ status: "skipped", reason: "indexing is disabled" })).summary, plain.summary)
})

test("native managed status wait read cancel session and batch operations use the engine", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "managed-native-tools-"))
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [cwd], grantedAt: new Date().toISOString() }
  const config: ManagedCommandConfig = {
    defaultSessionMode: "single", experimentalConcurrency: true, maxSessionsPerProject: 4, maxSessionsPerConversation: 4,
    maxConcurrentSessions: 4, maxConcurrentExecutionsPerProject: 8, maxForegroundExecutionsPerSession: 1,
    maxOutputCaptureBytesPerExecution: 1024 * 1024, maxOutputPreviewChars: 4000,
    executionTimeoutMs: 3000, toolCallWaitMs: 1500, hostWaitTimeoutMs: 1000,
    mutationConcurrency: "serialize_mutating", nativeToolPreference: "off",
    terminalPresentation: "none", recovery: "host_restart_lost", platformTarget: "linux",
    synchronousWait: { allowanceMs: 1500, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
  }
  const engine = new ManagedExecutionEngine({ config })
  const tools = workspaceTools(cwd, [], { managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } })
  try 
{
    const execution = await engine.start({
      invocationId: "inv-native-tools" as never,
      scope,
      cwd,
      command: "printf 'native-✓-東京'",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    const bash = tools.tools.find((tool) => tool.name === "bash")!
    const statusResult = await bash.run({ expression: `bash.status("${execution.executionId}")` })
    assert.match(statusResult.output, /exited/)
    const waitResult = await bash.run({ expression: `bash.wait({"executionIds":["${execution.executionId}"],"condition":"one"})` })
    assert.match(waitResult.output, /satisfied/)
    const normalizedWaitResult = await bash.run({ expression: `bash.wait({"executionIds":["${execution.executionId}"],"condition":"one"})` })
    assert.match(normalizedWaitResult.output, /satisfied/)
    const readResult = await bash.run({ expression: `bash.execution("${execution.executionId}").output.read()` })
    const readPage = JSON.parse(readResult.output)
    const readText = readPage.result?.text ?? readPage.result?.stdout ?? ""
    assert.match(readText, /native-✓-東京/, `direct execution read returned ${JSON.stringify(readPage)}`)
    const sessionResult = await bash.run({ expression: 'bash.sessions("list")' })
    assert.match(sessionResult.output, /session-/)
    const cancellable = await engine.start({
      invocationId: "inv-native-cancel" as never,
      scope,
      cwd,
      command: "sleep 30",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    })
    const cancelResult = await bash.run({ expression: `bash.cancel("${cancellable.executionId}")` })
    assert.match(cancelResult.output, /cancelled/)
  }
 finally 
{
    for (const session of await engine.sessions.list(scope)) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("bash busy recovery identifies the active execution and independent session recovery", async () => 
{
  const root = makeWorkspace()
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
  const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [root], grantedAt: new Date().toISOString() }
  const config = { experimentalConcurrency: false, maxConcurrentSessions: 1, maxConcurrentExecutionsPerProject: 4, maxConcurrentExecutionsPerSession: 1, captureMaxBytesPerExecution: 100000, captureMaxBytesPerProject: 1000000, toolCallWaitMs: 1000, executionTimeoutMs: 3000, hostWaitTimeoutMs: 1000 } as unknown as ManagedCommandConfig
  const engine = {
    start: async () => { throw new ManagedSessionBusyError("session-123" as never, "execution-456" as never) }
  } as never
  const tools = workspaceTools(root, [], { managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } })
  assert.equal(tools.tools.some((tool) => tool.name === "bash"), true)
  const result = await tools.run({ name: "bash", args: { expression: 'bash("session-123").run({"command":"npm test"})' } })
  assert.equal(result.failed, true)
  const recovery = JSON.parse(result.output)
  assert.equal(recovery.error.code, "MORIARTY_SESSION_BUSY")
  assert.match(recovery.error.message, /session-123/)
  assert.match(recovery.error.message, /execution-456/)
})

test("bash reports the exit code and retained output", async () => 
{
  const root = makeWorkspace()
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
  const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [root], grantedAt: new Date().toISOString() }
  const config = { experimentalConcurrency: false, maxConcurrentSessions: 1, maxConcurrentExecutionsPerProject: 4, maxConcurrentExecutionsPerSession: 1, captureMaxBytesPerExecution: 100000, captureMaxBytesPerProject: 1000000, toolCallWaitMs: 1000, executionTimeoutMs: 3000, hostWaitTimeoutMs: 1000 } as unknown as ManagedCommandConfig
  const engine = {
    start: async (request: { command: string }) => ({
      executionId: "execution-1", invocationId: "inv-1", sessionId: "session-1", scope, command: request.command,
      cwd: root, state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: 11, stderr: 0, terminal: 0 }
    }),
    readOutputBytes: async () => ({ executionId: "execution-1", state: "exited", chunks: [{ stream: "stdout", bytes: Buffer.from("3 passing\n"), text: "3 passing\n", byteOffset: 0, byteLength: 11 }], nextCursor: { stdout: 11, stderr: 0, terminal: 0 }, capturedComplete: "complete" }),
    sessions: { list: async () => [], create: async () => ({ sessionId: "session-1" }), close: async () => undefined, get: async () => undefined }
  } as never
  const tools = workspaceTools(root, [], { managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } })
  const result = await tools.run({ name: "bash", args: { expression: 'bash.run({"command":"npm test"})' } })
  assert.match(result.output, /3 passing/)
  assert.match(result.output, /exitCode/)
})

test("bash exposes cwd and temporary session parameters to the managed engine", async () => 
{
  let received: { mode?: "foreground" | "background"; sessionId?: string; cwd?: string; temporary?: boolean } | undefined
  const root = makeWorkspace()
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
  const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [root], grantedAt: new Date().toISOString() }
  const config = { experimentalConcurrency: false, maxConcurrentSessions: 1, maxConcurrentExecutionsPerProject: 4, maxConcurrentExecutionsPerSession: 1, captureMaxBytesPerExecution: 100000, captureMaxBytesPerProject: 1000000, toolCallWaitMs: 1000, executionTimeoutMs: 3000, hostWaitTimeoutMs: 1000 } as unknown as ManagedCommandConfig
  const engine = {
    start: async (request: { mode?: "foreground" | "background"; sessionId?: string; cwd?: string; temporary?: boolean }) => {
      received = { mode: request.mode, sessionId: request.sessionId, cwd: request.cwd, temporary: request.temporary }
      return { executionId: "execution-1", invocationId: "inv-1", sessionId: "session-1", scope, command: "npm test", cwd: request.cwd, state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: 2, stderr: 0, terminal: 0 } }
    },
    readOutputBytes: async () => ({ executionId: "execution-1", state: "exited", chunks: [{ stream: "stdout", bytes: Buffer.from("ok"), text: "ok", byteOffset: 0, byteLength: 2 }], nextCursor: { stdout: 2, stderr: 0, terminal: 0 }, capturedComplete: "complete" }),
    sessions: { list: async () => [], create: async () => ({ sessionId: "session-1" }), close: async () => undefined, get: async () => undefined }
  } as never
  const tools = workspaceTools(root, [], { managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } })
  const result = await tools.run({
    name: "bash",
    args: { expression: 'bash.run({"command":"npm test","cwd":"/tmp/moriarty-work","temporary":true,"mode":"foreground"})' }
  })
  assert.deepStrictEqual(received, { mode: "foreground", sessionId: undefined, cwd: "/tmp/moriarty-work", temporary: true })
  assert.match(result.output, /ok/)
  assert.strictEqual(result.failed, undefined)
})

test("search_code lists index hits within a budget, first among the tools", async () => 
{
  const root = makeWorkspace()
  const tools = workspaceTools(root, [], {
    codeSearch: {
      search: async (query) =>
        query === "nothing"
          ? []
          : [
              { file: path.join(root, "src", "warmer.ts"), startLine: 0, endLine: 4, score: 0.91, content: "export class ModelWarmer {\n}\n" },
              { file: path.join(root, "src", "main.ts"), startLine: 1, endLine: 1, score: 0.3, content: "x".repeat(7000) }
            ]
    }
  })
  assert.strictEqual(tools.tools[0].name, "search_code")
  const found = await tools.run({ name: "search_code", args: { query: "warm the model" } })
  assert.strictEqual(
    found.output,
    "src/warmer.ts:1-5 (relevance 0.91)\nexport class ModelWarmer {\n}\n\nsrc/main.ts:2-2 (relevance 0.30)\n… (not shown; read_file it)"
  )
  assert.strictEqual(found.summary, "searched the index for `warm the model` · 2 hits")
  assert.match((await tools.run({ name: "search_code", args: { query: "nothing" } })).output, /Nothing in the index matched/)
  assert.ok(!workspaceTools(root).tools.some((t) => t.name === "search_code" || t.name === "run_command"))
})

test("unchanged text-selection state does not repeat webview traffic", () => 
{
  const deduper = new SelectionDeduper()
  const first = {
    anchor: { line: 4, character: 2 },
    active: { line: 4, character: 9 }
  }
  assert.equal(deduper.unchanged("file:///workspace/src/a.ts", [first], "const a"), false)
  assert.equal(deduper.unchanged("file:///workspace/src/a.ts", [first], "const a"), true)
  const moved = {
    anchor: { line: 5, character: 2 },
    active: { line: 5, character: 9 }
  }
  assert.equal(deduper.unchanged("file:///workspace/src/a.ts", [moved], "const a"), false)
  assert.notEqual(
    selectionSignature("file:///workspace/src/a.ts", [first], "const a"),
    selectionSignature("file:///workspace/src/a.ts", [moved], "const a")
  )
})

test("webview payload diagnostics aggregate repeated payload types", () => 
{
  const diagnostics = new WebviewPayloadDiagnostics()
  diagnostics.record("moriarty-text-selection", "const a")
  diagnostics.record("moriarty-text-selection", "const a")
  diagnostics.record("moriarty-tool-steps", [{ id: "1", status: "done" }])
  const snapshot = diagnostics.snapshot()
  assert.equal(snapshot["moriarty-text-selection"].count, 2)
  assert.equal(snapshot["moriarty-text-selection"].bytes, snapshot["moriarty-text-selection"].maxBytes * 2)
  assert.equal(snapshot["moriarty-tool-steps"].count, 1)
  assert.ok(snapshot["moriarty-tool-steps"].bytes > 0)
})

test("ToolSteps suppresses duplicate unchanged snapshots", () => 
{
  // Advance the clock between two identical finish calls: a redundant finish must keep the original completion
  // timestamp and emit no new snapshot. This exercises real idempotency deterministically under any load.
  let now = 1_700_000_000_000
  const realNow = Date.now
  Date.now = () => now
  try
{
  let emissions = 0
  const steps = new ToolSteps(() =>
{
   emissions++
 })
  steps.start({ id: "0.0", name: "read_file", args: { path: "src/a.ts" } })
  assert.equal(emissions, 1)
  const finish = {
    id: "0.0",
    index: 0,
    mode: "native" as const,
    name: "read_file",
    summary: "read `src/a.ts`",
    output: "one",
    promptChars: 100
  }
  steps.finish(finish)
  assert.equal(emissions, 2)
  const endedAtMs = steps.steps[0].endedAtMs
  assert.ok(typeof endedAtMs === "number" && endedAtMs > 0)
  now += 5_000
  steps.finish(finish)
  assert.equal(emissions, 2, "an unchanged finish emits nothing even when the clock has advanced")
  assert.equal(steps.steps[0].endedAtMs, endedAtMs, "a redundant finish keeps the original completion timestamp")
  }
 finally
{
    Date.now = realNow
  }
})

test("ToolSteps shows each call as it starts and ends, and holds a command for Run or Skip", async () => 
{
  const sent: string[][] = []
  const steps = new ToolSteps((all) => sent.push(all.map((s) => `${s.id}:${s.status}:${s.summary}`)))
  steps.start({ id: "0.0", name: "grep", args: { pattern: "foo" } })
  assert.deepStrictEqual(sent.at(-1), ["0.0:running:Searching workspace: foo"])
  steps.finish({ id: "0.0", index: 0, mode: "native", summary: "searched for `foo` · 2 matches", output: "a:1\nb:2", promptChars: 0 })
  assert.deepStrictEqual(sent.at(-1), ["0.0:done:searched for `foo` · 2 matches"])
  assert.strictEqual(steps.steps[0].output, "a:1\nb:2")

  steps.start({ id: "1.0", name: "bash", args: { expression: 'bash.run({"command":"npm test"})' } })
  const ran = steps.approve("npm test")
  // The waiting summary is the resolved hierarchical invocation, not the old generic label.
  assert.deepStrictEqual(sent.at(-1)?.[1], "1.0:waiting:bash.run · npm test")
  assert.strictEqual(steps.steps[1].command, "npm test")
  steps.answer("1.0", true)
  assert.strictEqual(await ran, true)
  steps.finish({ id: "1.0", index: 1, mode: "native", summary: "ran `npm test` · exit 1", output: "fail", failed: true, promptChars: 0 })
  assert.strictEqual(steps.steps[1].status, "failed")

  steps.start({ id: "2.0", name: "bash", args: { expression: 'bash.run({"command":"rm -rf out"})' } })
  const skipped = steps.approve("rm -rf out")
  steps.answer("2.0", false)
  assert.strictEqual(await skipped, false)
  steps.finish({ id: "2.0", index: 2, mode: "native", summary: "`rm -rf out` skipped", output: "…", promptChars: 0 })
  assert.strictEqual(steps.steps[2].status, "skipped")

  steps.start({ id: "3.0", name: "bash", args: { expression: 'bash.run({"command":"make"})' } })
  const stopped = steps.approve("make")
  steps.cancelWaiting()
  assert.strictEqual(await stopped, false, "stopping the reply skips a waiting command")

  steps.reset()
  assert.deepStrictEqual(steps.steps, [])
})

test("ToolSteps registers the approval resolver before a waiting update can answer immediately", async () => 
{
  const steps = new ToolSteps((all) => 
{
    const waiting = all.find((step) => step.status === "waiting")
    if (waiting) steps.answer(waiting.id, true)
  })
  steps.start({ id: "immediate", name: "bash", args: { expression: 'bash.run({"command":"npm test"})' } })
  const answer = await Promise.race([
    steps.approve("npm test"),
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 100))
  ])
  assert.strictEqual(answer, true, "an immediate response is resolved through the registered approval")
})

test("partial native tool arguments remain inspectable during preparation", () => 
{
  const steps = new ToolSteps(() => undefined)
  steps.prepare("read_file", undefined, undefined, "{\"path\":\"src/", "call-read")
  assert.equal(steps.steps[0].status, "preparing")
  assert.equal(steps.steps[0].args?.arguments, "{\"path\":\"src/")
  steps.prepare("read_file", undefined, undefined, "{\"path\":\"src/example.ts\"}", "call-read")
  assert.equal(steps.steps[0].args?.arguments, "{\"path\":\"src/example.ts\"}")
  assert.match(steps.steps[0].summary, /Preparing file read/)
  steps.start({ id: "0.0", name: "read_file", args: { path: "src/example.ts" } })
  assert.equal(steps.steps[0].status, "running")
  assert.equal(steps.steps[0].preparation?.arguments, "{\"path\":\"src/example.ts\"}")
})

test("tool-call preparation is attached by name to the matching historical tool step", () => 
{
  const steps = new ToolSteps(() => undefined)
  steps.prepare("create_file", 2066, 14.8)
  steps.prepare("edit_file", 900, 12.0)
  steps.prepare("create_file", 120, 15.2)

  steps.start({ id: "0.0", name: "create_file", args: { path: "a.ts", content: "one" } })
  steps.start({ id: "0.1", name: "edit_file", args: { path: "b.ts", find: "x", replace: "y" } })
  steps.start({ id: "0.2", name: "create_file", args: { path: "c.ts", content: "three" } })

  assert.equal(steps.steps[0].preparation?.toolName, "create_file")
  assert.equal(steps.steps[0].preparation?.toolCallTokens, 2066)
  assert.equal(steps.steps[0].preparation?.processingRate, 14.8)
  assert.equal(steps.steps[1].preparation?.toolName, "edit_file")
  assert.equal(steps.steps[1].preparation?.toolCallTokens, 900)
  assert.equal(steps.steps[2].preparation?.toolName, "create_file")
  assert.equal(steps.steps[2].preparation?.toolCallTokens, 120)

  steps.finish({ id: "0.0", index: 0, mode: "native", name: "create_file", summary: "created `a.ts`", output: "created", promptChars: 0 })
  steps.finish({ id: "0.1", index: 1, mode: "native", name: "edit_file", summary: "edited `b.ts`", output: "edited", promptChars: 0 })
  steps.finish({ id: "0.2", index: 2, mode: "native", name: "create_file", summary: "created `c.ts`", output: "created", promptChars: 0 })

  assert.equal(steps.steps.length, 3)
  assert.equal(steps.steps[0].preparation?.toolCallTokens, 2066)
  assert.equal(steps.steps[2].preparation?.toolCallTokens, 120)
})

test("a running command can be stopped on its own: its step says stopped and the model is told", async () => 
{
  const sent: string[][] = []
  const steps = new ToolSteps((all) => sent.push(all.map((s) => `${s.id}:${s.status}:${s.stoppable ? "stop" : "-"}`)))
  let stops = 0
  steps.start({ id: "0.0", name: "bash", args: { expression: 'bash.run({"command":"npm run dev"})' } })
  steps.stoppable(() => stops++)
  assert.deepStrictEqual(sent.at(-1), ["0.0:running:stop"])
  steps.stop("0.0")
  steps.stop("0.0")
  assert.strictEqual(stops, 1, "a second click does nothing")
  steps.finish({ id: "0.0", index: 0, mode: "native", summary: "`npm run dev` stopped", output: "…", promptChars: 0 })
  assert.deepStrictEqual(sent.at(-1), ["0.0:stopped:-"])

  const root = makeWorkspace()
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
  const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [root], grantedAt: new Date().toISOString() }
  const config = { defaultSessionMode: "single", experimentalConcurrency: true, maxSessionsPerProject: 4, maxSessionsPerConversation: 4, maxConcurrentSessions: 4, maxConcurrentExecutionsPerProject: 8, maxForegroundExecutionsPerSession: 1, maxOutputCaptureBytesPerExecution: 1000000, maxOutputPreviewChars: 4000, executionTimeoutMs: 3000, toolCallWaitMs: 1500, hostWaitTimeoutMs: 1000, mutationConcurrency: "serialize_mutating", nativeToolPreference: "off", terminalPresentation: "none", recovery: "host_restart_lost", platformTarget: "linux", synchronousWait: { allowanceMs: 1500, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false } } as ManagedCommandConfig
  const engine = {
    start: async (request: { command: string }) => ({ executionId: "execution-stopped", invocationId: "inv-stopped", sessionId: "session-stopped", scope, command: request.command, cwd: root, state: "cancelled", terminationReason: "cancelled", capturedComplete: "complete", capturedBytes: { stdout: 20, stderr: 0, terminal: 0 } }),
    readOutputBytes: async () => ({ executionId: "execution-stopped", state: "cancelled", chunks: [{ stream: "stdout", bytes: Buffer.from("listening on 3000\n"), text: "listening on 3000\n", byteOffset: 0, byteLength: 20 }], nextCursor: { stdout: 20, stderr: 0, terminal: 0 }, capturedComplete: "complete" }),
    sessions: { list: async () => [], create: async () => ({ sessionId: "session-stopped" }), close: async () => undefined, get: async () => undefined }
  } as never
  const tools = workspaceTools(root, [], { managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } })
  const result = await tools.run({ name: "bash", args: { expression: 'bash.run({"command":"npm run dev"})' } })
  assert.match(result.output, /cancelled|stopped/i)
  assert.match(result.output, /listening on 3000/)
  assert.ok(!result.failed)
})

test("reasoning rounds and tool steps interleave in the order they happened", () => 
{
  const round = (id: string, at: number, order: number) => ({ id, text: id, complete: true, at, order })
  const step = (id: string, at: number, order: number) => ({ id, name: "grep", summary: id, status: "done" as const, at, order })
  const text = "Looked.\n\nFound it."
  const shape = (parts: ReturnType<typeof replyParts>) =>
    parts.map((part) =>
      "steps" in part ? `[${part.steps.map((s) => s.id).join(",")}]` : "round" in part ? `<${part.round.id}>` : JSON.stringify(part.text)
    )
  // Thinking, read_file, thinking, the text, grep, thinking, then the final text.
  const rounds = [round("r1", 0, 1), round("r2", 0, 3), round("r3", 9, 5)]
  const steps = [step("read", 0, 2), step("grep", 9, 4)]
  assert.deepStrictEqual(shape(replyParts(text, steps, rounds)), [
    "<r1>",
    "[read]",
    "<r2>",
    JSON.stringify("Looked.\n\n"),
    "[grep]",
    "<r3>",
    JSON.stringify("Found it.")
  ])
  // A round and a step at one place keep their arrival order, whichever list they came from.
  assert.deepStrictEqual(shape(replyParts(text, [step("late", 0, 2)], [round("early", 0, 1), round("later", 0, 3)])), [
    "<early>",
    "[late]",
    "<later>",
    JSON.stringify(text)
  ])
})

test("activity saved without an order goes before ordered activity, as it always did", () => 
{
  const text = "abc"
  const shape = (parts: ReturnType<typeof replyParts>) =>
    parts.map((part) => ("steps" in part ? `[${part.steps.map((s) => s.id).join(",")}]` : "round" in part ? `<${part.round.id}>` : JSON.stringify(part.text)))
  const legacyStep = { id: "s", name: "grep", summary: "s", status: "done" as const, at: 1 }
  assert.deepStrictEqual(shape(replyParts(text, [legacyStep], [{ id: "r", text: "t", complete: true }])), [
    "<r>",
    JSON.stringify("a"),
    "[s]",
    JSON.stringify("bc")
  ])
})

test("a round written inside a code block moves to where the block closes", () => 
{
  const text = "Look.\n```ts\nconst a = 1\n```\nDone."
  const parts = replyParts(text, [], [{ id: "r", text: "t", complete: true, at: text.indexOf("const") }])
  assert.deepStrictEqual(parts, [{ text: "Look.\n```ts\nconst a = 1\n```" }, { round: { id: "r", text: "t", complete: true, at: text.indexOf("const") } }, { text: "\nDone." }])
})

test("a reply's text is cut where its tools ran, never inside a code block", () => 
{
  const step = (id: string, at?: number) => ({ id, name: "grep", summary: id, status: "done" as const, ...(at === undefined ? {} : { at }) })
  const text = "Looking.\n\nFound it:\n```ts\nconst a = 1\n```\nDone."
  const shape = (parts: ReturnType<typeof replyParts>) =>
    parts.map((part) =>
      "steps" in part ? `[${part.steps.map((s) => s.id).join(",")}]` : "round" in part ? `<${part.round.id}>` : JSON.stringify(part.text)
    )
  assert.deepStrictEqual(shape(replyParts(text, [step("a", 8), step("b", 8)])), [
    JSON.stringify("Looking."),
    "[a,b]",
    JSON.stringify(text.slice(8))
  ])
  // Inside the fence: moved to just after it closes.
  const inside = text.indexOf("const")
  const close = text.indexOf("```\nDone") + 3
  assert.deepStrictEqual(shape(replyParts(text, [step("c", inside)])), [
    JSON.stringify(text.slice(0, close)),
    "[c]",
    JSON.stringify(text.slice(close))
  ])
  // Saved before steps had a place, or past the end: first, and last.
  assert.deepStrictEqual(shape(replyParts(text, [step("old"), step("late", 999)])), [
    "[old]",
    JSON.stringify(text),
    "[late]"
  ])
  assert.deepStrictEqual(shape(replyParts(text, [])), [JSON.stringify(text)])
})

test("the loop reports each call before and after it runs, and can leave step lines out of the text", async () => 
{
  const { client } = scripted([
    { calls: [{ id: "a", name: "find_symbol", arguments: "{\"name\":\"ModelWarmer\"}" }, { id: "b", name: "read_file", arguments: "{\"path\":\"nope.ts\"}" }] },
    "Answer."
  ])
  const events: string[] = []
  const text = await collect(
    withTools(client, workspaceTools(makeWorkspace()), {
      mode: "native",
      stepLines: false,
      onToolStart: (start) => events.push(`start ${start.id} ${start.name}`),
      onStep: (step) => events.push(`end ${step.id} ${step.failed ? "failed" : "ok"} ${step.output.split("\n")[0]}`)
    }).chat({ model: "m", messages: [{ role: "user", content: "Where?" }] })
  )
  assert.strictEqual(text, "Answer.")
  assert.deepStrictEqual(events, [
    "start 0.0 find_symbol",
    "end 0.0 ok src/warmer.ts:1: export class ModelWarmer {",
    "start 0.1 read_file",
    "end 0.1 failed nope.ts does not exist."
  ])
})

test("hosted providers use native tools when supported; Perplexity and QVAC use text", () => 
{
  const modes = Object.fromEntries(
    ["anthropic", "gemini", "mistral", "groq", "openrouter", "openai", "openai-chatgpt-plan", "copilot", "ollama", "lmstudio", "perplexity", "qvac", "moriarty-remote", "moriarty-p2p"].map((kind) => [kind, toolModeFor(kind)])
  )
  assert.deepStrictEqual(modes, {
    anthropic: "native",
    gemini: "native",
    mistral: "native",
    groq: "native",
    openrouter: "native",
    openai: "native",
    "openai-chatgpt-plan": "native",
    copilot: "native",
    ollama: "native",
    lmstudio: "native",
    perplexity: "text",
    qvac: "text",
    "moriarty-remote": "native",
    "moriarty-p2p": "native"
  })
})

test("a call written as code calls a function is read too, its arguments matched to the tool's", () => 
{
  const tools = [
    { name: "read_file", description: "", parameters: [{ name: "path", description: "" }, { name: "start_line", description: "", optional: true }] },
    { name: "grep", description: "", parameters: [{ name: "pattern", description: "" }, { name: "path", description: "", optional: true }] }
  ]
  const read = (text: string) => 
{
    const found = findToolCall(text, true)
    return found?.call ? nameArguments(found.call, tools) : found?.error
  }
  assert.deepStrictEqual(read("```tool\nfind_files(\"**/inference*adapter*\")\n```"), { name: "find_files", args: { "0": "**/inference*adapter*" } }, "an unknown tool keeps its positions")
  assert.deepStrictEqual(read("```tool\ngrep(\"a, b (c)\", 'src')\n```"), { name: "grep", args: { pattern: "a, b (c)", path: "src" } })
  assert.deepStrictEqual(read("```tool\nread_file(path=\"src/a.ts\", start_line=10)\n```"), { name: "read_file", args: { path: "src/a.ts", start_line: "10" } })
  assert.deepStrictEqual(read("```tool\nread_file(\"src/a.ts\", 10);\n```"), { name: "read_file", args: { path: "src/a.ts", start_line: "10" } })
  assert.deepStrictEqual(read("```tool\ngrep {\"pattern\": \"x\"}\n```"), { name: "grep", args: { pattern: "x" } })
  assert.deepStrictEqual(read("```tool\ngrep({\"pattern\": \"x\", \"path\": \"src\"})\n```"), { name: "grep", args: { pattern: "x", path: "src" } })
  assert.deepStrictEqual(read("<tool_call>\nlist_dir()\n</tool_call>"), { name: "list_dir", args: {} })
  assert.strictEqual(read("```tool\nplease read the file\n```"), "the call was not valid JSON")
})

test("the text protocol lists tools without the parentheses that invite function calls", async () => 
{
  const { client, requests } = scripted(["Hi."])
  await collect(withTools(client, workspaceTools(makeWorkspace())).chat({ model: "m", messages: [{ role: "user", content: "Hi" }] }))
  const system = requests[0].messages[0].content as string
  assert.match(system, /\n- read_file \{path\?, full_file\?, start_line\?, end_line\?, start_char\?, end_char\?, expected_hash\?\}: /)
  assert.doesNotMatch(system, /\n- \w+\(/)
})

test("a line that only looks numbered is code: find is tried as written first", () => 
{
  const status = "const STATUS = {\n  200: \"OK\",\n  404: \"Missing\",\n}\n"
  const plan = planReplacement(status, "  404: \"Missing\",", "  404: \"Not Found\",\n  410: \"Gone\",")
  assert.ok(typeof plan !== "string", String(plan))
  assert.strictEqual(plan.text, "  404: \"Not Found\",\n  410: \"Gone\",")
  const yaml = "ports:\n  8080: web\n  9090: metrics\n"
  const both = planReplacement(yaml, "  8080: web\n  9090: metrics", "  8080: web\n  9091: metrics")
  assert.ok(typeof both !== "string", String(both))
  assert.strictEqual(both.text, "  8080: web\n  9091: metrics")
  // A blank line whose number the model dropped still reads as pasted output.
  const gap = planReplacement("a\n\nb\n", "1: a\n\n3: b", "1: A\n\n3: B")
  assert.ok(typeof gap !== "string", String(gap))
  assert.strictEqual(gap.text, "A\n\nB")
  // Numbers pasted into replace alone, with a find that has none.
  const alone = planReplacement("a\nb\n", "a\nb", "1: x\n2: y")
  assert.ok(typeof alone !== "string", String(alone))
  assert.strictEqual(alone.text, "x\ny")
  // read_file's own numbers, rising by one, are still dropped, from find and replace alike.
  const pasted = planReplacement("a\nb\nc\n", "2: b\n3: c", "2: B\n3: C")
  assert.ok(typeof pasted !== "string", String(pasted))
  assert.deepStrictEqual([pasted.startLine, pasted.text], [1, "B\nC"])
})

test("a step is never put inside a code block, and a stray fence does not move it", () => 
{
  const step = (id: string, at: number) =>
    ({ id, name: "read_file", summary: id, status: "done", at }) as ToolStepView
  const where = (text: string, at: number) => 
{
    const parts = replyParts(text, [step("s", at)])
    const first = parts[0]
    return "text" in first ? first.text.length : 0
  }
  // A call's fence the loop cut out leaves an opening fence that never closes; a later code block is not its close.
  const stray = "Checking:\n```\n"
  const later = `${stray}Found it:\n\n\`\`\`ts\nconst a = 1\n\`\`\`\n`
  assert.strictEqual(where(later, stray.length), stray.length, "split where the step ran")
  // A four-backtick fence holding a three-backtick line closes only on four.
  const nested = "````md\n```\ninner\n```\n````\nafter"
  assert.strictEqual(where(nested, nested.indexOf("inner")), nested.indexOf("\nafter"))
  // A closing line with words after it is not a close.
  const notClose = "```js\nlet x\n``` not a close\n```\nafter"
  assert.strictEqual(where(notClose, notClose.indexOf("let")), notClose.indexOf("\nafter"))
  // Outside any fence the step stays put.
  assert.strictEqual(where("Plain text. More text.", 11), 11)
})

test("a find that misses shows the nearest lines as they are now, and where they differ", async () => 
{
  const file = [
    "import { a } from \"./a\"",
    "",
    "export function total(items: number[]) {",
    "  let sum = 0",
    "  for (const item of items) sum += item",
    "  return sum",
    "}",
    "",
    "export const unrelated = true"
  ].join("\n")
  const miss = planReplacement(file, "  let sum = 0\n  for (const item of items) sum += item * 2\n  return sum", "x") as string
  assert.strictEqual(
    miss,
    [
      "find is not in the file. The nearest match is lines 4–6, where line 5 is `for (const item of items) sum += item` but find has `for (const item of items) sum += item * 2`. As they are now:",
      "3: export function total(items: number[]) {",
      "4:   let sum = 0",
      "5:   for (const item of items) sum += item",
      "6:   return sum",
      "7: }",
      "Use edit_lines with the content_hash from read_file. To add new code, use insert_before or insert_after at the line it belongs next to."
    ].join("\n")
  )
  // A look-alike block (a sibling function, or the new code itself) is not offered as the place to edit.
  const twins = "export function add(a: number, b: number) {\n  // Adds them.\n  return a + b\n}\n"
  const sub = planReplacement(twins, "export function sub(a: number, b: number) {\n  // Subtracts them.\n  return a - b\n}", "x") as string
  assert.ok(!sub.includes("nearest match"), sub)
  assert.match(sub, /then make the change with edit_lines/)
  assert.match(planReplacement(file, "something else entirely()", "x") as string, /^find is not in the file; read the file again with read_file/, "nothing near enough")

  // The tool hands the model the whole refusal, not its first line.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-tools-"))
  fs.writeFileSync(path.join(root, "sum.ts"), file)
  const tools = workspaceTools(root, [], {
    legacyEditFile: true,
    edits: { mode: "apply", edit: async () => ({ ok: true, message: "Applied." }), create: async () => ({ ok: true, message: "Created." }) }
  })
  const result = await tools.run({ name: "edit_file", args: { path: "sum.ts", find: "  let sum = 1", replace: "  let sum = 2" } })
  assert.ok(result.failed)
  assert.match(result.output, /^sum\.ts: find is not in the file\. The nearest match is line 4, where line 4 is `let sum = 0` but find has `let sum = 1`\. As they are now:\n3: export function total/)
  assert.match(result.output, /insert_before or insert_after at the line it belongs next to\.$/)
  assert.strictEqual(result.summary, "edit_file failed · sum.ts: find is not in the file. The nearest match is line 4, where line 4 is `let sum = 0` but find has `let sum = 1`. As they are now:")
})

test("a message the user sent mid-reply shows among the steps where the model read it", () => 
{
  const sent: ToolStepView[][] = []
  const steps = new ToolSteps((list) => sent.push(list))
  steps.start({ id: "0.0", name: "read_file", args: { path: "a.ts" } })
  steps.said("q1", "Look in b.ts instead.")
  assert.deepStrictEqual(sent[sent.length - 1][1], {
    id: "said.q1",
    name: "said",
    summary: "Look in b.ts instead.",
    status: "done",
    said: true
  })
  steps.settle()
  assert.strictEqual(steps.steps[1].status, "done", "settling a stopped reply leaves what was said alone")
})

test("handing off a saved reply's steps leaves the next steps to show alone, with no resend of the reply", () => 
{
  const sent: ToolStepView[][] = []
  const steps = new ToolSteps((list) => sent.push(list))
  steps.start({ id: "0.0", name: "search_workspace", args: { query: "read_file" } })
  steps.finish({ id: "0.0", index: 0, mode: "native", summary: "searched", output: "hits", promptChars: 0 })
  steps.handOff()
  assert.deepStrictEqual(steps.steps, [], "the saved reply's steps are not kept for the next emission")
  steps.start({ id: "review.1", name: "read_file", args: { path: "src/a.ts" } })
  assert.deepStrictEqual(sent[sent.length - 1].map((step) => step.id), ["review.1"])
  steps.handOff()
  steps.start({ id: "1.0", name: "read_file", args: { path: "src/a.ts" } })
  assert.deepStrictEqual(sent[sent.length - 1].map((step) => step.id), ["1.0"], "a continuation's first call shows without the review")
})

test("the hook stores the bytes a real tool produced before fitting, and counts characters and bytes apart", async () => 
{
  const root = makeWorkspace()
  const body = Array.from({ length: 300 }, (_, index) => `export const value${index} = "éééé${"y".repeat(36)}"`).join("\n")
  fs.writeFileSync(path.join(root, "src", "big.ts"), body)
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage1-hook", writer: "stage1-hook" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const call = { name: "read_file", args: { path: "src/big.ts", start_line: 1, end_line: 300 } }
    const result = await workspaceTools(root).run(call)
    assert.strictEqual(result.integrity?.status, "complete", "the tool delivered the whole range it was asked for")
    assert.strictEqual(isRecordableToolResult(call, result), true, "a real run is recordable by the hook")
    const delivered = fitResult(result.output, 500)
    assert.ok(delivered.length < result.output.length, "what the model is given is a smaller copy than what was produced")
    const observation = await recordToolResult({ repository, scope }, call, { ...result, output: delivered }, { invocationId: "stage1-hook-1" })
    const stored = (await repository.projectObservations(scope, { path: "src/big.ts", toolName: "read_file" }))[0]
    assert.ok(stored !== undefined, "the production reader finds the record the hook wrote")
    assert.strictEqual(stored!.observationId, observation.id)
    const outcome = stored!.outcome
    assert.ok(outcome !== undefined, "the invocation has an outcome in the byte store")
    const payload = outcome!.streams[0]
    assert.strictEqual(payload.stream, "payload", "a string-only result stays one truthfully named stream")
    assert.strictEqual(stored!.originalChars, result.output.length, "the record reports what was produced, counted as characters")
    assert.strictEqual(payload.storedBytes, Buffer.byteLength(result.output, "utf8"), "and the same thing counted as bytes")
    assert.ok(payload.storedBytes > stored!.originalChars, "four multibyte characters make four extra bytes, so the two are measured apart")
    assert.ok(payload.storedBytes > delivered.length, "storage is not the display copy")
    assert.strictEqual(payload.storageComplete, "complete", "no cap was reached at this size")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("command stream Buffers are decoded for the model while raw bytes remain durable", async () => 
{
  const root = makeWorkspace()
  const utf8 = "héllo ✓ 東京\n"
  const stdout = Buffer.from(utf8, "utf8")
  const stderr = Buffer.from("⚠ problem\n", "utf8")
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
  const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [root], grantedAt: new Date().toISOString() }
  const config = { defaultSessionMode: "single", experimentalConcurrency: true, maxSessionsPerProject: 4, maxSessionsPerConversation: 4, maxConcurrentSessions: 4, maxConcurrentExecutionsPerProject: 8, maxForegroundExecutionsPerSession: 1, maxOutputCaptureBytesPerExecution: 1000000, maxOutputPreviewChars: 4000, executionTimeoutMs: 3000, toolCallWaitMs: 1500, hostWaitTimeoutMs: 1000, mutationConcurrency: "serialize_mutating", nativeToolPreference: "off", terminalPresentation: "none", recovery: "host_restart_lost", platformTarget: "linux", synchronousWait: { allowanceMs: 1500, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false } } as unknown as ManagedCommandConfig
  const engine = {
    start: async (request: { command: string }) => ({ executionId: "execution-utf8", invocationId: "inv-utf8", sessionId: "session-utf8", scope, command: request.command, cwd: root, state: "exited", exitCode: 7, capturedComplete: "complete", capturedBytes: { stdout: stdout.length, stderr: stderr.length, terminal: 0 } }),
    readOutputBytes: async () => ({ executionId: "execution-utf8", state: "exited", chunks: [{ stream: "stdout", bytes: stdout, text: utf8, byteOffset: 0, byteLength: stdout.length }, { stream: "stderr", bytes: stderr, text: "⚠ problem\n", byteOffset: 0, byteLength: stderr.length }], nextCursor: { stdout: stdout.length, stderr: stderr.length, terminal: 0 }, capturedComplete: "complete" }),
    sessions: { list: async () => [], create: async () => ({ sessionId: "session-utf8" }), close: async () => undefined, get: async () => undefined }
  } as never
  const result = await workspaceTools(root, [], { managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } }).run({
    name: "bash",
    args: { expression: 'bash.run({"command":"printf-streams"})' }
  })
  assert.match(result.output, /héllo ✓ 東京/)
  assert.match(result.output, /⚠ problem/)
  assert.doesNotMatch(result.output, /<Buffer/)
  assert.match(result.output, /exitCode/)
  assert.doesNotMatch(fitResult(result.output, 30), /<Buffer/)
})

test("a command result keeps the stream references its sink named and invents no stream for them", async () => 
{
  const root = makeWorkspace()
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const evidenceScope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage1-stream-refs", writer: "stage1-stream-refs" }
  await repository.initialize()
  await repository.getList(evidenceScope)
  try 
{
    const stdout = Buffer.from("stdout-✓-東京", "utf8")
    const stderr = Buffer.from("stderr-⚠", "utf8")
    const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
    const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [root], grantedAt: new Date().toISOString() }
    const config = { defaultSessionMode: "single", experimentalConcurrency: false, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1, maxConcurrentExecutionsPerProject: 4, maxForegroundExecutionsPerSession: 1, maxOutputCaptureBytesPerExecution: 1000000, maxOutputPreviewChars: 4000, executionTimeoutMs: 3000, toolCallWaitMs: 1000, hostWaitTimeoutMs: 1000, mutationConcurrency: "serialize_mutating", nativeToolPreference: "off", terminalPresentation: "none", recovery: "host_restart_lost", platformTarget: "linux", synchronousWait: { allowanceMs: 1000, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false } } as unknown as ManagedCommandConfig
    const engine = {
      start: async (request: { command: string }) => ({ executionId: "execution-refs", invocationId: "inv-refs", sessionId: "session-refs", scope, command: request.command, cwd: root, state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: stdout.length, stderr: stderr.length, terminal: 0 } }),
      readOutputBytes: async () => ({ executionId: "execution-refs", state: "exited", chunks: [{ stream: "stdout", bytes: stdout, text: "stdout-✓-東京", byteOffset: 0, byteLength: stdout.length }, { stream: "stderr", bytes: stderr, text: "stderr-⚠", byteOffset: 0, byteLength: stderr.length }], nextCursor: { stdout: stdout.length, stderr: stderr.length, terminal: 0 }, capturedComplete: "complete" }),
      sessions: { list: async () => [], create: async () => ({ sessionId: "session-refs" }), close: async () => undefined, get: async () => undefined }
    } as never
    const call = { name: "bash", args: { expression: 'bash.run({"command":"node --version"})' } }
    const result = await workspaceTools(root, [], { managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } }).run(call)
    assert.match(result.output, /stdout-✓-東京/)
    assert.match(result.output, /stderr-⚠/)
    const observation = await recordToolResult({ repository, scope: evidenceScope }, call, result, { invocationId: "stage1-stream-refs-1" })
    const outcome = (await repository.projectObservations(evidenceScope, { toolName: "bash" }))[0]?.outcome
    assert.ok(outcome !== undefined)
    assert.strictEqual(outcome!.observationId, observation.id)
    assert.strictEqual(outcome!.streams.length, 2, "separate named stdout and stderr streams are retained")
    assert.deepStrictEqual(outcome!.streams.map(stream => stream.stream), ["stdout", "stderr"])
    assert.strictEqual(outcome!.streams.find(stream => stream.stream === "stdout")?.storedBytes, stdout.length)
    assert.strictEqual(outcome!.streams.find(stream => stream.stream === "stderr")?.storedBytes, stderr.length)
    assert.strictEqual(outcome!.captureMode, "pipes", "the mode is what the tool saw, not what the store assumed")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the hook hands back the observation it recorded, and a retrieval is not stored as evidence content again", async () => 
{
  const root = makeWorkspace()
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage3-hook", writer: "stage3-hook" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const access = await repository.evidenceAccess(scope)
    const tools = workspaceTools(root, [], { evidence: { access } })
    const read = { name: "read_file", args: { path: "src/warmer.ts" } }
    const produced = await tools.run(read)
    const recorded = await recordToolResult({ repository, scope }, read, produced, { invocationId: "stage3-hook-read" })
    assert.equal(recorded.id.length, 36, "the hook names the real observation it wrote")
    const query = { name: "query_evidence", args: { observation_id: recorded.id, start_line: 1, end_line: 1 } }
    const answer = await tools.run(query)
    assert.equal(answer.observationId, recorded.id, "the retrieval names the record it answered from")
    assert.equal(isRecordableToolResult(query, answer), false, "and its text is not kept as model-visible evidence content (§4.3)")
    assert.equal((await repository.projectObservations(scope)).length, 1, "one observation: the read, not the retrieval")

    const sent: ToolStepView[][] = []
    const steps = new ToolSteps((list) => sent.push(list))
    steps.start({ id: "0.0", name: "query_evidence", args: { observation_id: recorded.id } })
    steps.finish({ id: "0.0", index: 0, mode: "native", name: "query_evidence", summary: "queried stored content", output: answer.output, observationId: answer.observationId, promptChars: 0 })
    assert.equal(steps.steps[0].observationId, recorded.id, "the step view shows the real id")
    steps.start({ id: "1.0", name: "grep", args: { pattern: "foo" } })
    steps.finish({ id: "1.0", index: 1, mode: "native", name: "grep", summary: "searched for `foo`", output: "a:1", promptChars: 0 })
    assert.equal(steps.steps[1].observationId, undefined, "and none is invented for a step that has none")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("Stage 6's single-item preference is offered only when the host holds the project scope, and a refused call is recorded as an attempt", async () => 
{
  const root = makeWorkspace()
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage6-chat-tools", writer: "stage6-chat-tools" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const access = await repository.evidenceAccess(scope)
    assert.strictEqual(workspaceTools(root, [], { evidence: { access } }).tools.some((tool) => tool.name === "set_evidence_favourite"), false,
      "without the project scope the preference tool is not offered, so no message can recommend it")
    const tools = workspaceTools(root, [], { evidence: { access, favourites: await repository.favourites(scope) } })
    assert.ok(tools.tools.some((tool) => tool.name === "set_evidence_favourite"), "with it, the tool runs on the same dispatch path as `query_evidence`")

    const read = { name: "read_file", args: { path: "src/warmer.ts" } }
    const produced = await tools.run(read)
    const recorded = await recordToolResult({ repository, scope }, read, produced, { invocationId: "stage6-chat-read" })
    const marked = await tools.run({ name: "set_evidence_favourite", args: { observation_id: recorded.id, favourite: true, request_id: "stage6-chat-mark" } })
    assert.ok(marked.output.startsWith("{"), `the answer for one record is an object: ${marked.output}`)
    assert.deepStrictEqual(JSON.parse(marked.output), { state: "changed", observation_id: recorded.id }, "the state, and nothing the model was not given")

    const refused = await tools.run({ name: "set_evidence_favourite", args: { observation_id: [recorded.id], favourite: true, request_id: "stage6-chat-refused" } }, { diagnostic: { operationId: "stage6-chat-refusal" } })
    assert.ok(refused.failed)
    assert.strictEqual(refused.error?.executed, false, "a refused call never claims it executed")
    const attempt = await recordToolResult({ repository, scope }, { name: "set_evidence_favourite", args: { observation_id: [recorded.id], favourite: true, request_id: "stage6-chat-refused" } }, refused, { invocationId: "stage6-chat-attempt" })
    const storedAttempt = (await repository.projectObservations(scope, { toolName: "set_evidence_favourite" })).find((entry) => entry.observationId === attempt.id)
    assert.ok(storedAttempt?.outcome !== undefined, "the refusal is recorded as a real attempt")
    assert.strictEqual(storedAttempt!.outcome!.executed, false, "and as an attempt that never ran")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
test("Stage 6's answer for one record never sends the default back", async () => 
{
  const root = makeWorkspace()
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage6-sparse", writer: "stage6-sparse" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const access = await repository.evidenceAccess(scope)
    const tools = workspaceTools(root, [], { evidence: { access, favourites: await repository.favourites(scope) } })
    // A short read answers as plain text; the envelope is what carries the fields, so this record needs one.
    fs.writeFileSync(path.join(root, "src", "big.ts"), "x".repeat(2000))
    const read = { name: "read_file", args: { path: "src/big.ts" } }
    const produced = await tools.run(read)
    const recorded = await recordToolResult({ repository, scope }, read, produced, { invocationId: "stage6-sparse-read" })
    const before = JSON.parse((await tools.run({ name: "query_evidence", args: { observation_id: recorded.id } })).output) as Record<string, unknown>
    assert.ok(!JSON.stringify(before).includes("favourite"), "no preference is reported as a default")
    await tools.run({ name: "set_evidence_favourite", args: { observation_id: recorded.id, favourite: true, request_id: "stage6-sparse-mark" } })
    const held = JSON.parse((await tools.run({ name: "query_evidence", args: { observation_id: recorded.id } })).output) as Record<string, unknown>
    assert.strictEqual(held.favourite, true, "a preference that exists is reported")
    const released = JSON.parse((await tools.run({ name: "set_evidence_favourite", args: { observation_id: recorded.id, favourite: false, request_id: "stage6-sparse-release" } })).output) as Record<string, unknown>
    assert.deepStrictEqual(released, { state: "changed", observation_id: recorded.id })
    assert.ok(!JSON.stringify(released).includes("false"), "releasing it is answered with the state, not by sending `favourite: false`")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a command hands the hook its streams in arrival order, not as one merged tail", async () => 
{
  const root = makeWorkspace()
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage10-order", writer: "stage10-order" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const capture = new CommandCapture({ command: "npm test", cwd: root, executionId: "exec-order", captureMode: "pipes", maxCaptureBytes: 200 })
    capture.launch()
    capture.record("stdout", Buffer.from("first\n"), "2026-12-06T00:00:01.000Z")
    capture.record("stderr", Buffer.from("second\n"), "2026-12-06T00:00:02.000Z")
    capture.record("stdout", Buffer.from("third\n"), "2026-12-06T00:00:03.000Z")
    capture.settle({ exitCode: 0, terminationReason: "exit" })
    const call = { name: "bash", args: { expression: 'bash.run({"command":"npm test"})' } }
    const result = { output: "", summary: "bash · npm test", failed: false, capture: capture.facts() }
    assert.equal(isRecordableToolResult(call, result), true, "a real run stays recordable by the hook")
    const input = toolObservationInput({ repository, scope }, call, result, "stage10-order-1", "exec-order")
    assert.ok(input.capture, "the hook records the capture, not a count-only summary")
    assert.deepEqual(input.capture!.chunks.map((chunk) => [chunk.stream, chunk.seq, chunk.bytes.toString(), chunk.receivedAt]), [
      ["stdout", 0, "first\n", "2026-12-06T00:00:01.000Z"],
      ["stdout", 1, "third\n", "2026-12-06T00:00:03.000Z"],
      ["stderr", 0, "second\n", "2026-12-06T00:00:02.000Z"]
    ], "each stream keeps the order its bytes arrived in, with the time it arrived")
    assert.equal(input.capture!.captureMode, "pipes")
    assert.equal(input.capture!.capture.originalBytes, 19, "what arrived is recorded, apart from what the display copy shows")
    assert.equal(input.capture!.capture.capturedBytes, 19, "the capture took every arrival it received")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("Stage 11: the lookup counts accepted facts and recorded observations apart, and names a retrieval tool only when this reply has one", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage11-lookup-"))
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  fs.writeFileSync(path.join(root, "src", "known.ts"), "one\ntwo\nthree\n")
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage11-lookup", writer: "stage11-lookup" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const access = await repository.evidenceAccess(scope)
    const tools = workspaceTools(root, [], { todos: { repository, scope, onChanged: () => undefined, options: { registeredTools: () => ["query_evidence"] } } })
    const read = { name: "read_file", args: { path: "src/known.ts" } }
    const produced = await tools.run(read)
    const recorded = await recordToolResult({ repository, scope }, read, produced, { invocationId: "stage11-lookup-read" })

    const answer = JSON.parse((await tools.run({ name: "twinny_evidence_lookup", args: { path: "src/known.ts" } })).output) as Record<string, unknown>
    assert.equal((answer.accepted_facts as { count: number }).count, 0, "no fact was proven for this path")
    const observations = answer.recorded_observations as { count: number; items: { observationId: string; retained: string; coverage: { fromLine: number }[]; gaps: unknown[]; retrievable: boolean }[] }
    assert.equal(observations.count, 1, "the recorded observation is still reported when facts are absent")
    assert.ok(String(answer.statement).includes("accepted facts are absent"), "zero facts is not read as no evidence")
    assert.equal(observations.items[0].observationId, recorded.id)
    assert.deepEqual(observations.items[0].coverage, [{ fromLine: 1, toLine: 3 }], "the coverage reported is what the store holds")
    assert.equal(answer.retrievable_through, "query_evidence", "named because this reply has it registered")

    const second = JSON.parse((await tools.run({ name: "twinny_evidence_lookup", args: { path: "src/known.ts" } })).output) as Record<string, unknown>
    assert.deepEqual(second.recorded_observations, answer.recorded_observations, "a repeated lookup answers from the same stored record")

    // With no retrieval tool registered for the reply, the answer must not recommend one.
    const bare = workspaceTools(root, [], { todos: { repository, scope, onChanged: () => undefined, options: { registeredTools: () => [] } } })
    const withoutTool = JSON.parse((await bare.run({ name: "twinny_evidence_lookup", args: { path: "src/known.ts" } })).output) as Record<string, unknown>
    assert.ok(!JSON.stringify(withoutTool).includes("query_evidence"), "no unregistered tool is named")
    assert.equal(withoutTool.retrievable_through, undefined)
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
