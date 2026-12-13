/**
 * Image-bearing tool results through the real tool loop: the bytes travel as image parts
 * beside the result, never as base64 text in the model's textual context, labelled as
 * tool-produced (never misattributed to the user), bounded per result, and explicitly
 * withholdable when the host knows the model has no vision capability.
 */
import * as assert from "node:assert"
import { test } from "node:test"

import type { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { withTools } from "../../extension/tools/loop"
import type { Tool, ToolResult, WorkspaceTools } from "../../extension/tools/workspace"

const IMAGE_DATA = "data:image/png;base64,QUJDRA=="
const IMAGE_B64 = "QUJDRA=="

const imageTool: Tool = {
  name: "shot",
  description: "Capture a fake viewport screenshot.",
  parameters: [],
  readOnly: true,
  async run(): Promise<ToolResult> {
    return {
      output: "captured viewport of tab bt-1",
      summary: "shot · captured viewport",
      images: [{ data: IMAGE_DATA, mimeType: "image/png", byteLength: 4, description: "viewport capture of tab bt-1" }]
    }
  }
}

const workspace: WorkspaceTools = {
  tools: [imageTool],
  orientation: "A fake workspace for image-result delivery.",
  run: (call) => imageTool.run(call.args)
}

type Call = { id: string; name: string; arguments: string }

const scripted = (replies: Array<{ text?: string; calls?: Call[]; textCall?: string }>) => {
  const requests: ChatRequest[] = []
  const client = {
    id: "scripted",
    chat(request: ChatRequest) {
      requests.push(structuredClone(request))
      const next = replies.shift() ?? {}
      return (async function* (): AsyncGenerator<ChatChunk> {
        if (next.calls) yield { content: "", toolCalls: next.calls, finishReason: "stop" }
        if (next.text) yield { content: next.text }
        if (next.textCall) yield { content: next.textCall }
      })()
    }
  } as unknown as InferenceClient
  return { client, requests }
}

const drain = async (stream: AsyncIterable<ChatChunk>): Promise<string> => {
  let text = ""
  for await (const chunk of stream) text += chunk.content ?? ""
  return text
}

const imagePartsOf = (message: { content?: unknown }): Array<{ type?: string; image_url?: { url?: string } }> =>
  Array.isArray(message.content) ? (message.content as Array<{ type?: string; image_url?: { url?: string } }>).filter((part) => part.type === "image_url") : []

test("native mode delivers tool-produced images as image parts, never as base64 text", async () => {
  const payloads: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = []
  const { client } = scripted([{ calls: [{ id: "c1", name: "shot", arguments: "{}" }] }, { text: "Done." }])
  const answer = await drain(withTools(client, workspace, {
    mode: "native",
    onRequestPayload: (_step, payload) => payloads.push(payload as { messages: Array<{ role?: string; content?: unknown }> })
  }).chat({ model: "test", messages: [{ role: "user", content: "Capture the tab." }] }))
  // The loop streams each step summary ahead of the answer, so the assertion is about the
  // finished reply and about no image byte ever reaching the streamed text.
  assert.ok(answer.trimEnd().endsWith("Done."), "the reply finishes with the model's answer")
  assert.ok(!answer.includes(IMAGE_B64), "no image byte reaches the streamed text")

  const last = payloads.at(-1)
  assert.ok(last)
  const toolMessage = last.messages.find((message) => message.role === "tool")
  assert.ok(toolMessage)
  assert.strictEqual(typeof toolMessage.content, "string")
  assert.ok(!String(toolMessage.content).includes(IMAGE_B64), "the tool result text carries no image bytes")

  const imageMessage = last.messages.find((message) => message.role === "user" && imagePartsOf(message).length > 0)
  assert.ok(imageMessage, "the image travels as an image part beside the result")
  const [part] = imagePartsOf(imageMessage)
  assert.strictEqual(part.image_url?.url, IMAGE_DATA)
  const note = Array.isArray(imageMessage.content)
    ? (imageMessage.content as Array<{ type?: string; text?: string }>).find((entry) => entry.type === "text")?.text ?? ""
    : ""
  assert.match(note, /Tool-produced, not user-attached/, "the image is labelled as tool-produced, never misattributed to the user")
  assert.match(note, /shot \(0\.0\)/, "the note names the producing tool and invocation")
})

test("vision-less delivery: the image is captured but explicitly not delivered", async () => {
  const payloads: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = []
  const { client } = scripted([{ calls: [{ id: "c1", name: "shot", arguments: "{}" }] }, { text: "Done." }])
  const answer = await drain(withTools(client, workspace, {
    mode: "native",
    deliverToolImages: false,
    onRequestPayload: (_step, payload) => payloads.push(payload as { messages: Array<{ role?: string; content?: unknown }> })
  }).chat({ model: "test", messages: [{ role: "user", content: "Capture the tab." }] }))
  assert.ok(answer.trimEnd().endsWith("Done."), "the reply finishes with the model's answer")
  assert.ok(!answer.includes(IMAGE_B64), "no image byte reaches the streamed text")

  const last = payloads.at(-1)
  assert.ok(last)
  assert.ok(last.messages.every((message) => imagePartsOf(message).length === 0), "no image part is sent when delivery is withheld")
  const note = last.messages.find((message) => message.role === "user" && typeof message.content === "string" && message.content.includes("not delivered"))
  assert.ok(note, "the result text says the image was captured but not delivered")
})

test("text mode carries the image parts beside the tool-result turn", async () => {
  const payloads: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = []
  const { client } = scripted([{ textCall: "```tool\n{\"name\":\"shot\",\"arguments\":{}}\n```" }, { text: "Done." }])
  const answer = await drain(withTools(client, workspace, {
    mode: "text",
    onRequestPayload: (_step, payload) => payloads.push(payload as { messages: Array<{ role?: string; content?: unknown }> })
  }).chat({ model: "test", messages: [{ role: "user", content: "Capture the tab." }] }))
  assert.ok(answer.trimEnd().endsWith("Done."), "the reply finishes with the model's answer")
  assert.ok(!answer.includes(IMAGE_B64), "no image byte reaches the streamed text")

  const last = payloads.at(-1)
  assert.ok(last)
  const imageMessage = last.messages.find((message) => imagePartsOf(message).length > 0)
  assert.ok(imageMessage)
  assert.strictEqual(imagePartsOf(imageMessage)[0].image_url?.url, IMAGE_DATA)
  const toolTurn = last.messages.find((message) => message.role === "user" && typeof message.content === "string" && message.content.includes("<tool_result"))
  assert.ok(toolTurn)
  assert.ok(!String(toolTurn.content).includes(IMAGE_B64), "the tool-result text carries no image bytes")
})

test("more images than the bound are named, not sent", async () => {
  const many: Tool = {
    ...imageTool,
    async run(): Promise<ToolResult> {
      return {
        output: "captured six views",
        summary: "shot · six views",
        images: Array.from({ length: 6 }, (_, index) => ({ data: `data:image/png;base64,QUJD${index}`, mimeType: "image/png", byteLength: 4, description: `view ${index}` }))
      }
    }
  }
  const workspaceMany: WorkspaceTools = { tools: [many], orientation: "", run: (call) => many.run(call.args) }
  const payloads: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = []
  const { client } = scripted([{ calls: [{ id: "c1", name: "shot", arguments: "{}" }] }, { text: "Done." }])
  await drain(withTools(client, workspaceMany, {
    mode: "native",
    onRequestPayload: (_step, payload) => payloads.push(payload as { messages: Array<{ role?: string; content?: unknown }> })
  }).chat({ model: "test", messages: [{ role: "user", content: "Capture the views." }] }))

  const last = payloads.at(-1)
  assert.ok(last)
  const imageMessage = last.messages.find((message) => imagePartsOf(message).length > 0)
  assert.ok(imageMessage)
  assert.strictEqual(imagePartsOf(imageMessage).length, 4, "the per-result bound holds")
  const note = Array.isArray(imageMessage.content)
    ? (imageMessage.content as Array<{ type?: string; text?: string }>).find((entry) => entry.type === "text")?.text ?? ""
    : ""
  assert.match(note, /2 further image\(s\) not delivered/)
})