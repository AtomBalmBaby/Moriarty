import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { ABE_PAIRS, abeObjectEnd, AbePolicy, encodeAbeString, parseAbeDocument } from "../../extension/tools/abe"
import { findToolCall, parseStrictJson } from "../../extension/tools/protocol"
import { EditSink, workspaceTools } from "../../extension/tools/workspace"

const enabled = (accepted: AbePolicy["accepted"] = ["square"], preferred: AbePolicy["preferred"] = accepted[0]): AbePolicy =>
  ({ enabled: true, preferred, accepted })

test("ordinary JSON is unchanged with ABE disabled", () => {
  const source = "{\"path\":\"src/a.ts\",\"line\":1,\"flag\":true}"
  const parsed = parseAbeDocument(source)
  assert.equal("error" in parsed, false)
  if (!("error" in parsed)) assert.deepEqual(parsed.value, JSON.parse(source))
  assert.equal("error" in parseStrictJson(source), false)
})

test("all delimiter profiles and mixed JSON values round-trip exactly", () => {
  const payload = "  \"quotes\" \\\\ regex /\\d+/; \n{\"nested\":true}\n"
  for (const profile of ["square", "angle", "corner", "guillemet"] as const) {
    const policy = enabled([profile])
    const encoded = encodeAbeString(payload, policy)
    assert.equal(encoded.startsWith(ABE_PAIRS[profile][0]), true)
    const source = `{"path":"src/a.ts","content":${encoded},"plain":"ordinary"}`
    const parsed = parseAbeDocument(source, policy)
    assert.equal("error" in parsed, false)
    if (!("error" in parsed)) {
      assert.deepEqual(parsed.value, { path: "src/a.ts", content: payload, plain: "ordinary" })
    }
  }
})

test("mixed ordinary and ABE values decode without reinterpreting payload brackets", () => {
  const policy = enabled()
  const source = "{\"name\":\"replace_text\",\"arguments\":{\"path\":\"x.ts\",\"old_text\":\"a {\\\"b\\\": 1}\",\"new_text\":⟦b = /[{}]+/;\nconst s = \"x\";\n⟧}}"
  const parsed = parseAbeDocument(source, policy)
  assert.equal("error" in parsed, false)
  if (!("error" in parsed)) {
    const value = parsed.value as Record<string, unknown>
    const args = (value.arguments as Record<string, unknown>)
    assert.equal(args.old_text, "a {\"b\": 1}")
    assert.equal(args.new_text, "b = /[{}]+/;\nconst s = \"x\";\n")
  }
})

test("collision payloads are encoded with ordinary JSON fallback", () => {
  const policy = enabled(["square", "angle"])
  const payload = "has ⟧ ⟫ 「 」 « » and also \\ and \""
  assert.equal(encodeAbeString(payload, policy), JSON.stringify(payload))
  const parsed = parseAbeDocument(`{"content":${JSON.stringify(payload)}}`, policy)
  assert.equal("error" in parsed, false)
  if (!("error" in parsed)) assert.equal((parsed.value as { content: string }).content, payload)
})

test("malformed ABE and duplicate keys return actionable errors", () => {
  const policy = enabled()
  const missing = parseAbeDocument("{\"content\":⟦unterminated}", policy)
  assert.equal("error" in missing, true)
  if ("error" in missing) assert.match(missing.error, /missing closing delimiter/)
  const dup = parseAbeDocument("{\"x\":1,\"x\":2}", policy)
  assert.equal("error" in dup, true)
  if ("error" in dup) assert.match(dup.error, /Duplicate JSON object key/)
})

test("streaming UTF-8 and delimiter fragments assemble to one complete object", () => {
  const policy = enabled(["square", "angle"])
  const payload = "const name = \"雪\";\nconst re = /[a-z]+/;\n"
  const text = `{"name":"create_file","arguments":{"path":"unicode.ts","content":⟦${payload}⟧}}`
  for (let i = 1; i < text.length; i++) {
    const a = text.slice(0, i)
    const b = text.slice(i)
    assert.equal(abeObjectEnd(a + b, 0, policy), text.length)
  }
  const found = findToolCall(`\`\`\`tool\n${text}\n\`\`\``, true, policy)
  assert.equal(found?.error, undefined)
  assert.equal(found?.call?.name, "create_file")
})

test("decoded create_file content produces exact intended file changes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "twinny-abe-edit-"))
  try {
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
      create: async (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, content)
        return { ok: true, message: "created", persisted: true, finalText: content }
      }
    }
    const result = await workspaceTools(root, [], { edits: sink, git: false, instructions: false }).run({ name: "create_file", args: args as Record<string, string> })
    assert.notEqual(result.failed, true, result.output)
    assert.equal(fs.readFileSync(path.join(root, "src", "example.ts"), "utf8"), intended)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
