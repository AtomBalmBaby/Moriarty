import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"

import { NativeProtocolClient } from "../../native-protocol"
const settleUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return await predicate()
}

test("Mission 11.1 live Jarvis agentic session", { skip: process.env.MORIARTY_LIVE !== "1" }, async () => {
  const client = new NativeProtocolClient({
    host: "127.0.0.1",
    port: 1701,
    participant: "mission11-1-live-jarvis"
  })

  client.connect()
  assert.equal(await settleUntil(() => client.isConnected(), 5000), true, "the live native engine connection was not established")

  const create = await client.invoke("session.create", {
    title: "Mission 11.1 live Jarvis acceptance",
    projectScope: "mission-11-1-live",
    sessionId: "mission-11-1-live-jarvis"
  })
  assert.equal(create.succeeded, true, JSON.stringify(create.error ?? create.result))

  const testPath = "/tmp/moriarty-mission-11-1-live.txt"
  try { fs.unlinkSync(testPath) } catch {}

  const submit = await client.invoke("session.agent.submit", {
    sessionId: "mission-11-1-live-jarvis",
    content: `Use the native filesystem tool to create ${testPath} with exactly "Mission 11.1 Jarvis wrote this.". Then read it back and verify the content. Finally delete the file and confirm it is gone. Do not call any capability directly; generate tool calls through this session.`,
    provider: "451dc8a7-dcb5-45c3-be69-5ce827ba7ba2",
    model: "qwen4-35b-a3b-gsq-rco-iq2_s"
  })
  assert.equal(submit.succeeded, true, JSON.stringify(submit.error ?? submit.result))

  let lastDiagnosticAt = 0
  assert.equal(await settleUntil(async () => {
    const history = await client.invoke("session.history", { sessionId: "mission-11-1-live-jarvis", limit: 256 })
    const status = await client.invoke("session.agent.status", { sessionId: "mission-11-1-live-jarvis" })
    if (!history.succeeded) return false
    const records = history.result && typeof history.result === "object" ? (history.result as { records?: unknown }).records : undefined
    if (Array.isArray(records) && Date.now() - lastDiagnosticAt > 5000)
    {
      lastDiagnosticAt = Date.now()
      console.log(JSON.stringify({ status: status.result, records }))
    }
    return Array.isArray(records)
      && records.some((entry) => typeof entry === "object" && entry !== null && (entry as { kind?: unknown }).kind === "tool_invocation"
        && typeof (entry as { payload?: unknown }).payload === "string"
        && ((entry as { payload: string }).payload.includes("filesystem.delete") || (entry as { payload: string }).payload.includes("delete")))
      && records.some((entry) => typeof entry === "object" && entry !== null && (entry as { kind?: unknown }).kind === "tool_result")
      && records.some((entry) => typeof entry === "object" && entry !== null && (entry as { kind?: unknown }).kind === "assistant_response")
      && !fs.existsSync(testPath)
  }, 180000), true, "Jarvis did not complete a model-generated native write/read/delete tool cycle")

  assert.equal(fs.existsSync(testPath), false, "the model-generated delete was not observed")
  client.dispose()
})
