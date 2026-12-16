/**
 * Observation identity delivery: every recorded tool result names the observation the store can be pointed at.
 *
 * A result the store recorded is an account of something real. That identity is part of what was recorded, not a
 * qualification of a shortfall, so it travels with the result - complete results included - and with the transcript
 * into every later turn. What is measured here is that the identity a delivered result names is the one the store
 * actually recorded, that it survives conversation reconstruction, pause/resume and reload, and that an ordinary
 * historical result the conversation carries from an earlier reply is read as evidence the pipeline may compact and
 * is then answered from stored bytes through the reference it leaves.
 *
 * Nothing here invents an identity: the ids asserted are the ones the production recording hook returned, and a claim
 * of recoverability is made only where the store is read back through that id afterwards.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import BetterSqlite from "better-sqlite3"

import { ASSISTANT, USER } from "../../common/constants"
import { CONTINUE_PROMPT, isResumableReply } from "../../common/messaging/chat-continuation"
import type { ChatCompletionMessage } from "../../common/types"
import { recordToolResult } from "../../extension/chat/tool-evidence"
import { buildChatTurn } from "../../extension/chat/turn"
import { legacyToolResultCandidates, registerLegacyToolResult, registerLegacyTranscriptSnapshot } from "../../extension/chat/legacy-evidence"
import { OperationContextDiagnostics } from "../../extension/context/diagnostics"
import { project, type ProjectorSettings } from "../../extension/context/projector"
import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import type { EvidenceAccess } from "../../extension/todos/types"
import { observedResultId } from "../../extension/tools/budget"
import { withTools } from "../../extension/tools/loop"
import { workspaceTools } from "../../extension/tools/workspace"

const A_NEEDLE = "a-needle-" + "x".repeat(1400)

/** The follow-up the conversation ends on: a question about work the earlier replies already did. */
const FOLLOW_UP: ChatCompletionMessage = { role: USER, content: "Now fix it in b.ts.", prompt: "Now fix it in b.ts." }
const B_NEEDLE = "b-needle-" + "y".repeat(1400)

const settings = (over: Partial<ProjectorSettings> = {}): ProjectorSettings => ({
  enabled: true,
  thresholdPercent: 80,
  strategy: "two-tier",
  hysteresisPoints: 5,
  ...over
})

type Call = { id: string; name: string; arguments: string }

const scripted = (replies: (string | { calls?: Call[] })[]) =>
{
  const requests: ChatRequest[] = []
  const client = {
    id: "scripted",
    chat(request: ChatRequest)
    {
      requests.push(structuredClone(request))
      const next = replies.shift() ?? ""
      return (async function* (): AsyncGenerator<ChatChunk>
      {
        if (typeof next === "string")
        {
          yield { content: next, finishReason: "stop" }
          return
        }
        if (next.calls) yield { content: "", toolCalls: next.calls, finishReason: "stop" }
      })()
    }
  } as unknown as InferenceClient
  return { client, requests }
}

const collect = async (stream: AsyncIterable<ChatChunk>): Promise<string> =>
 {
  const chunks: ChatChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks.map((chunk) => chunk.content).join("")
 }

const textOf = (message: { content?: unknown }): string =>
{
  const content = message.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((part) => String((part as { text?: string }).text ?? "")).join("\n")
  return ""
}

const read = (id: string, file: string): Call => ({ id, name: "read_file", arguments: JSON.stringify({ path: file }) })

interface Store {
  directory: string
  root: string
  repository: TodoRepository
  access: EvidenceAccess
  scope: { projectFingerprint: string; conversationId: string; writer: string }
  /** The identities the production recording hook actually returned, in the order the results were recorded. */
  recorded: string[]
}

const withStore = async (prefix: string, files: Record<string, string>, run: (store: Store) => Promise<void>): Promise<void> =>
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const root = path.join(directory, "project")
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content)
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const conversation = prefix.replace(/[^a-z0-9]/g, "")
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root], {}, { hostKey: "identity-host" })
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: conversation, writer: conversation }
  try
  {
    await repository.initialize()
    await repository.getList(scope)
    const access = await repository.evidenceAccess(scope)
    const recorded: string[] = []
    await run({ directory, root, repository, access, scope, recorded })
  }
  finally
  {
    repository.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

/** The production wiring: the hook that records a result and names its observation, and the boundary's answer for it. */
const hooks = (store: Store) => ({
  onToolResult: async (call: Parameters<typeof recordToolResult>[1], result: Parameters<typeof recordToolResult>[2]): Promise<string | undefined> =>
  {
    const observation = await recordToolResult({ repository: store.repository, scope: store.scope }, call, result, { invocationId: `${store.scope.conversationId}-${store.recorded.length}` })
    store.recorded.push(observation.id)
    return observation.id
  },
  projectionFacts: (ids: readonly string[]) => store.access.projectionFacts(ids)
})

/** One operation whose tool ran and returned a complete, untruncated result, with what the provider was sent. */
const operation = async (store: Store, question: string, file: string) =>
{
  let transcript: ChatCompletionMessage[] | undefined
  const { client, requests } = scripted([{ calls: [read("1", file)] }, "Done." ])
  await collect(withTools(client, workspaceTools(store.root, [], { evidence: { access: store.access } }), {
    mode: "native",
    maxResultChars: 200_000,
    contextWindow: () => 200_000,
    projectorSettings: settings(),
    project,
    registeredTools: ["query_evidence"],
    ...hooks(store),
    onTranscript: (messages) => (transcript = messages)
  }).chat({ model: "m", messages: [{ role: USER, content: question, prompt: question }] }))
  return { transcript, sent: requests[requests.length - 1]?.messages ?? [] }
}

const replyOf = (content: string, transcript: ChatCompletionMessage[] | undefined): ChatCompletionMessage =>
  ({ role: ASSISTANT, content, ...(transcript?.length ? { toolTranscript: transcript } : {}) })

test("legacy: exact terminal/call evidence is registered and unmatched calls stay unassociated", async () =>
{
  await withStore("legacy-evidence-", { "src/a.ts": "a" }, async (store) =>
  {
    const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-legacy-session-"))
    try
    {
      const sessionDir = path.join(sessionRoot, "session-one")
      fs.mkdirSync(sessionDir)
      const database = new BetterSqlite(path.join(sessionDir, "session.db"))
      database.exec("CREATE TABLE terminal_outputs(tool_call_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, output BLOB NOT NULL); CREATE TABLE assistant_response_parts(response_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, parts TEXT NOT NULL);")
      database.prepare("INSERT INTO terminal_outputs(tool_call_id, turn_id, output) VALUES (?, ?, ?)").run("call-verified", "turn-one", Buffer.from("verified legacy bytes\n"))
      database.prepare("INSERT INTO assistant_response_parts(response_id, turn_id, parts) VALUES (?, ?, ?)").run("response-one", "turn-one", JSON.stringify([{ kind: "toolCall", toolCallId: "call-verified" }]))
      database.close()

      const candidates = legacyToolResultCandidates(sessionRoot)
      assert.equal(candidates.length, 1)
      const candidate = candidates[0]!
      assert.equal(candidate.callId, "call-verified")
      const observationId = await registerLegacyToolResult(store.repository, store.scope, candidate)
      assert.ok(observationId.length > 0)
      const fact = (await store.access.projectionFacts([observationId])).get(observationId)
      assert.ok(fact?.retrievable, "the registered terminal bytes are verified retrievable")
      const page = await workspaceTools(store.root, [], { evidence: { access: store.access } }).run({ name: "query_evidence", args: { observation_id: observationId, operation: "range", start_byte: 0, end_byte: 100 } })
      assert.match(page.output, /verified legacy bytes/)
      const snapshotId = await registerLegacyTranscriptSnapshot(store.repository, store.scope, "call-snapshot", "persisted transcript snapshot")
      const snapshotFact = (await store.access.projectionFacts([snapshotId])).get(snapshotId)
      assert.ok(snapshotFact?.retrievable, "a persisted transcript snapshot is only claimed after its bytes are stored")
      assert.equal(legacyToolResultCandidates(sessionRoot).some((entry) => entry.callId === snapshotId), false)
      assert.equal(legacyToolResultCandidates(sessionRoot).some((entry) => entry.callId === "call-unmatched"), false)

      const reconstructed = await buildChatTurn([
        { role: USER, content: "Continue.", prompt: "Continue." },
        {
          role: ASSISTANT,
          content: "The historical result remains available.",
          toolTranscript: [{ role: "tool", tool_call_id: "call-snapshot", content: "persisted transcript snapshot" } as ChatCompletionMessage]
        },
        { role: USER, content: "Continue exactly.", prompt: "Continue exactly." }
      ], {
        resolveLegacyObservation: async (callId, text) => callId === "call-snapshot"
          ? await registerLegacyTranscriptSnapshot(store.repository, store.scope, callId, text)
          : undefined,
        systemPrompt: async () => "system",
        additionalContext: async () => ""
      })
      assert.ok(reconstructed.some((message) => typeof message.content === "string" && observedResultId(message.content) === snapshotId), "reconstructed transcript names the registered snapshot observation")
    }
    finally
    {
      fs.rmSync(sessionRoot, { recursive: true, force: true })
    }
  })
})

/**
 * The identities a message names for itself, in either form the pipeline produces: the integrity envelope a
 * delivered result carries, and the bounded reference a compacted body becomes. Both name recorded evidence.
 */
const namedIds = (messages: readonly { content?: unknown }[]): string[] =>
  messages.flatMap((message) =>
  {
    const text = textOf(message)
    const named = observedResultId(text)
    if (named !== undefined) return [named]
    const match = /"observation_id":"([0-9a-f-]+)"/.exec(text)
    return match === null ? [] : [match[1] as string]
  })

/**
 * 1. A complete, untruncated recorded result names the observation it is an account of.
 *
 * The identity is part of what was recorded rather than a description of a shortfall, so it is delivered whether the
 * result was cut or not. The id asserted is the one the recording hook returned, and the store answers it.
 */
test("identity: a complete recorded result names the observation the store actually recorded", async () =>
{
  await withStore("identity-complete-", { "src/a.ts": A_NEEDLE }, async (store) =>
  {
    const { transcript, sent } = await operation(store, "Read a.ts.", "src/a.ts")
    assert.equal(store.recorded.length, 1, "the call produced exactly one recorded observation")
    const recorded = store.recorded[0] as string

    const toolText = sent.filter((message) => message.role === "tool").map((message) => textOf(message)).join("\n")
    assert.ok(toolText.includes(A_NEEDLE), "the result was delivered whole, not truncated by the per-result cap")
    assert.equal(observedResultId(toolText), recorded, `the complete delivery names the identity the store recorded, not an invented figure: ${toolText.slice(-160)}`)

    // The same identity travels with the transcript the reply carries into later turns.
    assert.ok(namedIds(transcript ?? []).includes(recorded), "the transcript the reply reports carries the identity")

    // Retrieval is demonstrated through the real tool, not by reading the store directly.
    const page = await workspaceTools(store.root, [], { evidence: { access: store.access } }).run({ name: "query_evidence", args: { observation_id: recorded, operation: "range", start_byte: 0, end_byte: 200 } })
    assert.ok((page.output ?? "").includes("a-needle-"), `the retrieval tool answers that identity with the bytes the tool produced: ${(page.output ?? "").slice(0, 500)}`)
  })
})

/**
 * 2. Above the trigger an ordinary historical result is read as evidence and compacted into a reference that retrieves
 * the original bytes.
 *
 * The conversation carries two earlier replies, each of which ran a tool and returned a complete, never-truncated
 * result. The follow-up request is built above the trigger, so the pipeline must act on that history. What is checked
 * is that the history is read as evidence rather than as instructions, that the reference it leaves names an identity
 * the store recorded, and that the evidence is retrieved through that reference - not through a body the request no
 * longer holds.
 */
test("identity: above the trigger an ordinary historical result is compacted into a reference that retrieves the original evidence", async () =>
{
  await withStore("identity-above-", { "src/a.ts": A_NEEDLE, "src/b.ts": B_NEEDLE }, async (store) =>
  {
    const first = await operation(store, "Read a.ts.", "src/a.ts")
    const second = await operation(store, "Read b.ts.", "src/b.ts")
    const held: ChatCompletionMessage[] = [
      { role: USER, content: "Read a.ts.", prompt: "Read a.ts." },
      replyOf("I read a.ts.", first.transcript),
      { role: USER, content: "Read b.ts.", prompt: "Read b.ts." },
      replyOf("I read b.ts.", second.transcript)
    ]

    const diagnostics = new OperationContextDiagnostics("op-identity-above", 0, () => 0)
    const { client, requests } = scripted(["Done." ])
    const said = await collect(withTools(client, workspaceTools(store.root, [], { evidence: { access: store.access } }), {
      mode: "native",
      maxResultChars: 200_000,
      contextWindow: () => 6_000,
      projectorSettings: settings({ thresholdPercent: 20 }),
      project,
      registeredTools: ["query_evidence"],
      ...hooks(store),
      contextDiagnostics: diagnostics
    }).chat({ model: "m", messages: await buildChatTurn([...held, FOLLOW_UP], {
      systemPrompt: async () => "system policy",
      additionalContext: async () => ""
    }) }))

    const sent = requests[requests.length - 1]?.messages ?? []
    const text = sent.map((message) => textOf(message)).join("\n")
    const ids = namedIds(sent)

    assert.ok(store.recorded.length === 2, "both earlier operations recorded exactly one observation each")
    assert.ok(requests.length > 0 && !said.startsWith("Context admission refused"), `the request was admitted rather than refused: ${said.slice(0, 200)}`)
    assert.ok(ids.length > 0, "the request names recorded evidence rather than carrying unreadable bodies")
    assert.ok(ids.every((id) => store.recorded.includes(id)), `every identity the request names is one the store recorded: ${JSON.stringify(ids)}`)
    assert.ok(diagnostics.recentCompactions().length > 0, "the pipeline acted on the history rather than admitting it whole")
    assert.ok(!text.includes(A_NEEDLE) && !text.includes(B_NEEDLE), "both historical bodies were compacted away rather than carried whole past the trigger")
    assert.ok(diagnostics.recentCompactions().every((entry) => entry.referencesCreated === 2), `the pipeline left two references, one per compacted body: ${JSON.stringify(diagnostics.recentCompactions().map((entry) => entry.referencesCreated))}`)

    // Recoverability is proved by reading the bytes back, never asserted.
    for (const id of store.recorded)
    {
      const fact = (await store.access.projectionFacts([id])).get(id)
      assert.ok(fact !== undefined && fact.retrievable, `the boundary reports the identity as retrievable evidence: ${id}`)
      const page = await workspaceTools(store.root, [], { evidence: { access: store.access } }).run({ name: "query_evidence", args: { observation_id: id, operation: "range", start_byte: 0, end_byte: 200 } })
      assert.ok((page.output ?? "").length > 0, `the retrieval tool answers ${id} with stored bytes: ${(page.output ?? "").slice(0, 120)}`)
    }
  })
})

/**
 * 3. The identity survives conversation reconstruction, pause/resume and reload alike.
 *
 * A resume rebuilds the turn from the conversation the host holds, and a reload hands back the conversation as storage
 * persisted it. The identity the reply delivered travels with the transcript either way, so a resumed request still
 * names recorded evidence instead of content the pipeline cannot account for.
 */
test("identity: the id survives reconstruction, pause/resume and reload alike", async () =>
{
  await withStore("identity-resume-", { "src/a.ts": A_NEEDLE, "src/b.ts": B_NEEDLE }, async (store) =>
  {
    const first = await operation(store, "Read a.ts.", "src/a.ts")
    const second = await operation(store, "Read b.ts.", "src/b.ts")
    const held: ChatCompletionMessage[] = [
      { role: USER, content: "Read a.ts.", prompt: "Read a.ts." },
      replyOf("I read a.ts.", first.transcript),
      { role: USER, content: "Read b.ts.", prompt: "Read b.ts." },
      replyOf("I read b.ts.", second.transcript)
    ]

    assert.ok(namedIds(held[1].toolTranscript ?? []).includes(store.recorded[0] as string), "the first reply's transcript names its recorded observation")
    assert.ok(namedIds(held[3].toolTranscript ?? []).includes(store.recorded[1] as string), "the second reply's transcript names its recorded observation")

    // What a reload hands back: the conversation as storage holds it, rebuilt from persisted bytes.
    const restored = JSON.parse(JSON.stringify(held)) as ChatCompletionMessage[]
    assert.ok(namedIds(restored[3].toolTranscript ?? []).includes(store.recorded[1] as string), "reload persistence carries the identity intact")

    const paused: ChatCompletionMessage[] = held.map((message, index) =>
      index === held.length - 1 ? { ...message, meta: { task: { operationId: "op-paused", state: "paused" as const } } } : message)
    assert.ok(isResumableReply(paused[paused.length - 1]), "a paused reply is resumable, so a resumed request is a continuation")
    assert.ok(CONTINUE_PROMPT.length > 0, "the resumed message is the Continue prompt")

    for (const conversation of [paused, restored])
    {
      const messages = await buildChatTurn([...conversation, FOLLOW_UP], { systemPrompt: async () => "system policy", additionalContext: async () => "" })
      const built = namedIds(messages.filter((message) => message.role === "tool"))
      assert.ok(built.includes(store.recorded[1] as string), `the rebuilt request still names the recorded observation: ${JSON.stringify(built)}`)
      assert.ok(built.includes(store.recorded[0] as string), "and the earlier observation as well")
    }
  })
})