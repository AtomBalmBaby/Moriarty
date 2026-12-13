import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { ABE_PAIRS, abeEncodingInstructions, abeObjectEnd, AbePolicy, encodeAbeString, parseAbeDocument, resolveAbePolicy } from "../../extension/tools/abe"
import { contentHash, patchedText, planLineEdits } from "../../extension/tools/line-edit"
import { withTools } from "../../extension/tools/loop"
import { findToolCall, parseStrictJson, toolDefinition, toolInstructions } from "../../extension/tools/protocol"
import { EditSink, workspaceTools } from "../../extension/tools/workspace"

const enabled = (accepted: AbePolicy["accepted"] = ["square"], preferred: AbePolicy["preferred"] = accepted[0]): AbePolicy =>
  ({ enabled: true, preferred, accepted })

test("ordinary JSON is unchanged with ABE disabled", () => 
{
  const source = "{\"path\":\"src/a.ts\",\"line\":1,\"flag\":true}"
  const parsed = parseAbeDocument(source)
  assert.equal("error" in parsed, false)
  if (!("error" in parsed)) assert.deepEqual(parsed.value, JSON.parse(source))
  assert.equal("error" in parseStrictJson(source), false)
})

test("all delimiter profiles and mixed JSON values round-trip exactly", () => 
{
  const payload = "  \"quotes\" \\\\ regex /\\d+/; \n{\"nested\":true}\n"
  for (const profile of ["square", "angle", "corner", "guillemet"] as const) 
{
    const policy = enabled([profile])
    const encoded = encodeAbeString(payload, policy)
    assert.equal(encoded.startsWith(ABE_PAIRS[profile][0]), true)
    const source = `{"path":"src/a.ts","content":${encoded},"plain":"ordinary"}`
    const parsed = parseAbeDocument(source, policy)
    assert.equal("error" in parsed, false)
    if (!("error" in parsed)) 
{
      assert.deepEqual(parsed.value, { path: "src/a.ts", content: payload, plain: "ordinary" })
    }
  }
})

test("mixed ordinary and ABE values decode without reinterpreting payload brackets", () => 
{
  const policy = enabled()
  const source = "{\"name\":\"replace_text\",\"arguments\":{\"path\":\"x.ts\",\"old_text\":\"a {\\\"b\\\": 1}\",\"content\":⟦b = /[{}]+/;\nconst s = \"x\";\n⟧}}"
  const parsed = parseAbeDocument(source, policy)
  assert.equal("error" in parsed, false)
  if (!("error" in parsed)) 
{
    const value = parsed.value as Record<string, unknown>
    const args = (value.arguments as Record<string, unknown>)
    assert.equal(args.old_text, "a {\"b\": 1}")
    assert.equal(args.content, "b = /[{}]+/;\nconst s = \"x\";\n")
  }
})

test("collision payloads are encoded with ordinary JSON fallback", () => 
{
  const policy = enabled(["square", "angle"])
  const payload = "has ⟧ ⟫ 「 」 « » and also \\ and \""
  assert.equal(encodeAbeString(payload, policy), JSON.stringify(payload))
  const parsed = parseAbeDocument(`{"content":${JSON.stringify(payload)}}`, policy)
  assert.equal("error" in parsed, false)
  if (!("error" in parsed)) assert.equal((parsed.value as { content: string }).content, payload)
})

test("malformed ABE and duplicate keys return actionable errors", () => 
{
  const policy = enabled()
  const missing = parseAbeDocument("{\"content\":⟦unterminated}", policy)
  assert.equal("error" in missing, true)
  if ("error" in missing) assert.match(missing.error, /missing closing delimiter/)
  const dup = parseAbeDocument("{\"x\":1,\"x\":2}", policy)
  assert.equal("error" in dup, true)
  if ("error" in dup) assert.match(dup.error, /Duplicate JSON object key/)
})

test("streaming UTF-8 and delimiter fragments assemble to one complete object", () => 
{
  const policy = enabled(["square", "angle"])
  const payload = "const name = \"雪\";\nconst re = /[a-z]+/;\n"
  const text = `{"name":"create_file","arguments":{"path":"unicode.ts","content":⟦${payload}⟧}}`
  for (let i = 1; i < text.length; i++) 
{
    const a = text.slice(0, i)
    const b = text.slice(i)
    assert.equal(abeObjectEnd(a + b, 0, policy), text.length)
  }
  const found = findToolCall(`\`\`\`tool\n${text}\n\`\`\``, true, policy)
  assert.equal(found?.error, undefined)
  assert.equal(found?.call?.name, "create_file")
})

test("decoded create_file content produces exact intended file changes", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-abe-edit-"))
  try 
{
    const intended = "export const q = \"雪\";\nconst re = /\\d+/;\n"
    const policy = enabled()
    const encoded = encodeAbeString(intended, policy)
    const source = `{"name":"create_file","arguments":{"path":"src/example.ts","content":${encoded}}}`
    const parsed = parseAbeDocument(source, policy)
    assert.equal("error" in parsed, false)
    if ("error" in parsed) return
    const args = (parsed.value as { arguments: Record<string, unknown> }).arguments
    const sink: EditSink = {
      mode: "apply",
      read: async (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined,
      edit: async () => ({ ok: true, message: "edited" }),
      create: async (file, content) => 
{
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, content)
        return { ok: true, message: "created", persisted: true, finalText: content }
      }
    }
    const result = await workspaceTools(root, [], { edits: sink, git: false, instructions: false }).run({ name: "create_file", args: args as Record<string, string> })
    assert.notEqual(result.failed, true, result.output)
    assert.equal(fs.readFileSync(path.join(root, "src", "example.ts"), "utf8"), intended)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("encoder obeys disabled mode and preferred profiles are added to the accepted decoder allowlist", () => 
{
  const payload = "literal « and ⟦ remain exact"
  assert.equal(encodeAbeString(payload, { enabled: false, preferred: "abe-ceiling", accepted: ["square"] }), JSON.stringify(payload))

  const resolved = resolveAbePolicy(
    { enabled: true, preferred: "square", accepted: ["square"] },
    { providers: { strata: { models: { "qwen3.8": { preferred: "abe-flat-paren", accepted: ["jrs-square"] } } } } },
    "strata",
    "qwen3.8"
  )
  assert.equal(resolved.preferred, "abe-flat-paren")
  assert.equal(resolved.accepted.includes("abe-flat-paren"), true)
  assert.equal(resolved.accepted.includes("jrs-square"), true)
  assert.equal(encodeAbeString("hello", resolved).startsWith("⟮"), true)
})

test("encoding diagnostics distinguish JSON, ABE and mixed string values", () => 
{
  const policy = enabled(["abe-ceiling", "jrs-square"])
  const jsonOnly = parseAbeDocument("{\"path\":\"x.ts\",\"content\":\"hello\"}", policy)
  assert.equal("error" in jsonOnly ? "" : jsonOnly.encoding, "json")
  assert.equal("error" in jsonOnly ? "" : jsonOnly.profiles.length, 0)

  const abeOnly = parseAbeDocument("{\"content\":⌈hello⌉}", enabled(["abe-ceiling"]))
  assert.equal("error" in abeOnly ? "" : abeOnly.encoding, "abe")
  assert.equal("error" in abeOnly ? "" : abeOnly.profiles[0], "abe-ceiling")

  const mixed = parseAbeDocument("{\"path\":\"x.ts\",\"content\":⟦world⟧}", enabled(["jrs-square"]))
  assert.equal("error" in mixed ? "" : mixed.encoding, "mixed")
  assert.equal("error" in mixed ? "" : mixed.profiles[0], "jrs-square")
})

test("provider-bound tool prompt adds ABE once only when enabled", () => 
{
  const policy = enabled(["abe-ceiling"], "abe-ceiling")
  const instruction = abeEncodingInstructions(policy)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-abe-schema-"))
  fs.writeFileSync(path.join(root, "panel.tsx"), "a\n")
  const editSink: EditSink = {
    mode: "apply",
    read: async () => "a\n",
    edit: async () => ({ ok: true, message: "applied" }),
    create: async () => ({ ok: true, message: "created" }),
    editLines: async () => ({ ok: true, message: "applied", contentHash: "xxh64:0000000000000000", persisted: true })
  }
  const editTool = workspaceTools(root, [], { edits: editSink, git: false, instructions: false }).tools.find((tool) => tool.name === "edit_lines")
  if (editTool) 
{
    const native = toolDefinition(editTool)
    assert.deepEqual((native.parameters as { required: string[] }).required, ["expected_hash", "edits"])
  }
  fs.rmSync(root, { recursive: true, force: true })
  const enabledPrompt = toolInstructions(
    [{ name: "edit_lines", description: "Edit lines", parameters: [] }],
    "",
    true,
    instruction
  )
  assert.equal(enabledPrompt.split("When Atom Balm Escape").length - 1, 1)
  assert.match(enabledPrompt, /⌈/)
  assert.match(enabledPrompt, /Keep all/)
  assert.match(enabledPrompt, /collision/)

  const disabledPrompt = toolInstructions(
    [{ name: "edit_lines", description: "Edit lines", parameters: [] }],
    "",
    true,
    ""
  )
  assert.equal(disabledPrompt.includes("Atom Balm Escape"), false)
})

test("fragmented native ABE arguments dispatch exact edit_lines replace_text results", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-abe-native-"))
  try 
{
    const original = "const first = \"hello\";\n" +
      "const pattern = /\\\\d+\\\\s+\"quoted\"/;\n"
    fs.writeFileSync(path.join(root, "source.ts"), original)
    const text = "const pattern = /\\\\d+\\\\s+\"quoted\"/;"
    const replacement = "const pattern = /[A-Z]+\\s+\"雪\"/;"
    const argumentsText =
      `{"path":"source.ts","expected_hash":"${await contentHash(original)}","edits":[` +
      "{\"operation\":\"replace_text\",\"line\":2,\"old_text\":" +
      `⟦${text}⟧,"content":⟦${replacement}⟧}]}`
    const first = argumentsText.slice(0, Math.floor(argumentsText.length / 2))
    const second = argumentsText.slice(Math.floor(argumentsText.length / 2))
    const requests: ChatRequest[] = []
    const client = {
      id: "fragmented-abe-mock",
      capabilities: () => ["chat" as const],
      chat(request: ChatRequest) 
{
        requests.push(request)
        return (async function* (): AsyncGenerator<ChatChunk> 
{
          yield { content: "", toolCalls: [{ id: "call-1", name: "edit_lines", arguments: first }] }
          yield { content: "", toolCalls: [{ id: "call-1", name: "", arguments: second }], finishReason: "stop" }
        })()
      }
    } as unknown as InferenceClient

    let textBefore = original
    const sink: EditSink = {
      mode: "apply",
      read: async (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined,
      edit: async () => ({ ok: true, message: "edited" }),
      create: async () => ({ ok: true, message: "created", persisted: true }),
      async editLines(file, request, save) 
{
        const patches = await planLineEdits(textBefore, request)
        textBefore = patchedText(textBefore, patches)
        fs.writeFileSync(file, textBefore)
        return { ok: true, message: "applied", persisted: save, contentHash: await contentHash(textBefore) }
      }
    }
    const tools = workspaceTools(root, [], { edits: sink, git: false, instructions: false })
    const policy = enabled(["jrs-square"], "jrs-square")
    const instruction = abeEncodingInstructions(policy)
    const stream = withTools(client, tools, {
      mode: "native",
      abe: policy,
      abeInstruction: instruction,
      maxSteps: 2,
      stepLines: false
    }).chat({ model: "qwen3.8", messages: [{ role: "user", content: "Replace the pattern." }] })
    for await (const chunk of stream) 
{
      // Consume the tool loop result.
      void chunk
    }
    const expected = "const first = \"hello\";\n" + replacement + "\n"
    assert.equal(fs.readFileSync(path.join(root, "source.ts"), "utf8"), expected)
    assert.match(requests[0].messages[0].content as string, /When Atom Balm Escape/)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})
