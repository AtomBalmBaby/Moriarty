/**
 * Conversational context continuity: what each conversation-construction path actually sends to the provider.
 *
 * The working architectural principle is that conversation construction preserves continuity and context management
 * decides what may be compacted. `buildChatTurn` treats a reply a Continue carries on from differently from an
 * ordinary follow-up: the former replays its tool steps as the model saw them, the latter carries only the most recent
 * reply's clipped notes. These cases measure, over the same conversation and the same preceding tool activity, what
 * each path really sends: the provider-bound messages, the tool history, the evidence references and the context
 * accounting - and whether the excluded history is recoverable from what is sent.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { ASSISTANT, USER } from "../../common/constants"
import { CONTINUE_PROMPT, isContinuationText, isResumableReply } from "../../common/messaging/chat-continuation"
import type { ChatCompletionMessage } from "../../common/types"
import { buildChatTurn } from "../../extension/chat/turn"
import { OperationContextDiagnostics } from "../../extension/context/diagnostics"
import { project, type ProjectorSettings } from "../../extension/context/projector"
import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { withTools } from "../../extension/tools/loop"
import { workspaceTools } from "../../extension/tools/workspace"

const UUID = "22222222-2222-4222-8222-222222222222"
/** A whole tool result body, as it sat in the conversation when the tool ran. */
const A_BODY = "a-body-" + "x".repeat(1500)
const B_BODY = "b-body-" + "x".repeat(1500)
/** The head of a body, which survives even a clip to the notes budget. */
const A_HEAD = "a-body-"
const B_HEAD = "b-body-"
/** The header `buildChatTurn` puts in front of the previous reply's notes. */
const NOTES_HEADER = "[For reference: the tool calls and results behind your previous reply."

const settings = (over: Partial<ProjectorSettings> = {}): ProjectorSettings => ({
  enabled: true,
  thresholdPercent: 80,
  strategy: "two-tier",
  hysteresisPoints: 5,
  ...over
})

const recoverable = (ids: readonly string[]) =>
  new Map(ids.map((id) => [id, { validity: "current" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 400 }, favourite: false }]))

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

const collect = async (stream: AsyncIterable<ChatChunk>) => 
{
  const chunks: ChatChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const workspace = (files: Record<string, string>) => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-continuity-"))
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content)
  return root
}

const charsOf = (messages: readonly { content?: unknown }[]): number =>
  messages.reduce((sum, message) => sum + textOf(message).length, 0)

/** What a provider-bound message says: its text, or the text of its parts. */
const textOf = (message: { content?: unknown }): string => 
{
  const content = message.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((part) => String((part as { text?: string }).text ?? "")).join("\n")
  return ""
}

const read = (id: string, file: string): Call => ({ id, name: "read_file", arguments: JSON.stringify({ path: file }) })

/** One operation's tool activity, with the notes and transcript the loop reported for it. */
const operation = async (root: string, question: string, file: string) => 
{
  let notes: string | undefined
  let transcript: ChatCompletionMessage[] | undefined
  const { client } = scripted([{ calls: [read("1", file)] }, "Done." ])
  await collect(withTools(client, workspaceTools(root), {
    mode: "native",
    maxResultChars: 200_000,
    contextWindow: () => 200_000,
    projectorSettings: settings(),
    project,
    registeredTools: ["query_evidence"],
    projectionFacts: (observationIds) => recoverable(observationIds),
    onToolResult: async () => UUID,
    onNotes: (value) => (notes = value),
    onTranscript: (messages) => (transcript = messages)
  }).chat({ model: "m", messages: [{ role: USER, content: question, prompt: question }] }))
  return { notes, transcript }
}

/**
 * The conversation the webview holds after two operations, each of which ran a tool and returned a body. This is the
 * same conversation and the same preceding tool activity for every path below.
 */
const priorActivity = async (root: string) => 
{
  const first = await operation(root, "Read a.ts.", "a.ts")
  const second = await operation(root, "Read b.ts.", "b.ts")
  const held: ChatCompletionMessage[] = [
    { role: USER, content: "Read a.ts.", prompt: "Read a.ts." },
    { role: ASSISTANT, content: "I read a.ts.", ...(first.notes ? { toolNotes: first.notes } : {}), ...(first.transcript?.length ? { toolTranscript: first.transcript } : {}) },
    { role: USER, content: "Read b.ts.", prompt: "Read b.ts." },
    { role: ASSISTANT, content: "I read b.ts.", ...(second.notes ? { toolNotes: second.notes } : {}), ...(second.transcript?.length ? { toolTranscript: second.transcript } : {}) }
  ]
  return { held, first, second }
}

const withMeta = (held: ChatCompletionMessage[], meta: ChatCompletionMessage["meta"]): ChatCompletionMessage[] =>
  held.map((message, index) => (index === held.length - 1 ? { ...message, meta } : message))

type Measurement = {
  label: string
  continuing: boolean
  toolMessages: number
  chars: number
  wholeA: boolean
  wholeB: boolean
  headA: boolean
  headB: boolean
  notesHeader: boolean
  observation: boolean
  historyCarriesTranscript: boolean
  planned: number
  compactions: number
}

/** Builds the turn for one path and dispatches it through the real loop, measuring what reached the provider. */
const probe = async (root: string, held: ChatCompletionMessage[], last: ChatCompletionMessage, continuing: boolean, label: string): Promise<Measurement> => 
{
  const diagnostics = new OperationContextDiagnostics("op-" + label, 0, () => 0)
  const histories: ChatCompletionMessage[][] = []
  const turn = {
    systemPrompt: async () => "system policy",
    additionalContext: async (_question: string, _sources: ReadonlySet<string>, history: ChatCompletionMessage[]) => 
{
      histories.push(structuredClone(history))
      return ""
    }
  }
  const messages = await buildChatTurn([...held, last], turn, { continuing })
  const { client, requests } = scripted(["Done." ])
  await collect(withTools(client, workspaceTools(root), {
    mode: "native",
    maxResultChars: 200_000,
    contextWindow: () => 200_000,
    projectorSettings: settings(),
    project,
    registeredTools: ["query_evidence"],
    projectionFacts: (observationIds) => recoverable(observationIds),
    onToolResult: async () => UUID,
    contextDiagnostics: diagnostics
  }).chat({ model: "m", messages }))

  const sent = requests[0]?.messages ?? []
  const text = sent.map((message) => textOf(message)).join("\n")
  return {
    label,
    continuing,
    toolMessages: sent.filter((message) => message.role === "tool").length,
    chars: charsOf(sent),
    wholeA: text.includes(A_BODY),
    headA: text.includes(A_HEAD),
    wholeB: text.includes(B_BODY),
    headB: text.includes(B_HEAD),
    notesHeader: text.includes(NOTES_HEADER),
    observation: text.includes(UUID),
    historyCarriesTranscript: (histories[0] ?? []).some((message) => (message.toolTranscript?.length ?? 0) > 0),
    planned: diagnostics.statistics().requests,
    compactions: diagnostics.recentCompactions().length
  }
}

const report = (measurement: Measurement) => console.log("CONTINUITY " + JSON.stringify(measurement))

const FOLLOW_UP: ChatCompletionMessage = { role: USER, content: "Now implement the fix in b.ts.", prompt: "Now implement the fix in b.ts." }

/**
 * 1. An ordinary follow-up question.
 *
 * The earlier operation's tool activity is not sent at all, and the immediately preceding reply's is reduced to a
 * clipped notes block. Neither is replaced by anything the store can answer, so the model cannot ask for it back.
 */
test("continuity: an ordinary follow-up question carries neither tool history nor a reference to what was left out", async () => 
{
  const root = workspace({ "a.ts": A_BODY, "b.ts": B_BODY })
  try 
{
    const { held, first, second } = await priorActivity(root)
    // The conversation the webview holds does carry both bodies, as the model saw them while the tools ran.
    assert.ok(JSON.stringify(held).includes(A_BODY) && JSON.stringify(held).includes(B_BODY), "the held conversation carries both result bodies")
    assert.ok((first.notes ?? "").includes(A_HEAD) && (second.notes ?? "").includes(B_HEAD), "each reply reported notes naming its own call and result")

    const measurement = await probe(root, held, FOLLOW_UP, false, "follow-up")
    report(measurement)

    assert.strictEqual(measurement.toolMessages, 0, "no tool result message is sent on an ordinary follow-up")
    assert.strictEqual(measurement.wholeA, false, "the earlier operation's result body is not sent whole")
    assert.strictEqual(measurement.headA, false, "the earlier operation is excluded entirely, not even its head survives")
    assert.strictEqual(measurement.headB, true, "only the latest reply's activity survives, as clipped notes")
    assert.strictEqual(measurement.notesHeader, true, "and it arrives under the notes header, not as tool history")
    assert.strictEqual(measurement.wholeB, false, "the latest reply's result is not sent whole either: it survives only as a clipped note")
    assert.strictEqual(measurement.observation, false, "no observation id is sent, so nothing left out is recoverable through the store")
    // The transcript fields travel into the history handed to context retrieval, though nothing sent to the model carries them.
    assert.strictEqual(measurement.historyCarriesTranscript, true, "the retrieval history still carries the transcript fields, so retrieval sees what the request does not send")
    assert.ok(measurement.chars < JSON.stringify(held).length, "the sent turn is smaller than the conversation by exactly the history it dropped")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 2. Additional implementation guidance.
 *
 * A follow-up that asks for more work rather than a question takes exactly the same shape: the exclusion depends on
 * whether the message is a continuation, never on what it asks for.
 */
test("continuity: additional implementation guidance takes the same shape as an ordinary follow-up", async () => 
{
  const root = workspace({ "a.ts": A_BODY, "b.ts": B_BODY })
  try 
{
    const { held } = await priorActivity(root)
    const guidance: ChatCompletionMessage = { role: USER, content: "Implement the helper and add focused tests for it.", prompt: "Implement the helper and add focused tests for it." }
    const measurement = await probe(root, held, guidance, false, "guidance")
    report(measurement)

    const question = await probe(root, held, FOLLOW_UP, false, "follow-up-again")
    report(question)

    assert.strictEqual(measurement.toolMessages, 0, "guidance carries no tool history")
    assert.strictEqual(measurement.headA, false, "and excludes the earlier operation entirely")
    assert.strictEqual(measurement.headB, true, "only the latest reply's clipped notes survive")
    assert.strictEqual(measurement.observation, false, "no reference to what was left out")
    assert.strictEqual(measurement.toolMessages, question.toolMessages, "the shape does not depend on what the message asks for")
    assert.strictEqual(measurement.headA, question.headA, "neither path excludes a different amount of history")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 3. An explicit Continue.
 *
 * The reply the question carries on from replays its tool steps as the model saw them, so it resumes with its own
 * calls and results. An earlier operation is still not replayed: `continuedIndexes` stops at the first non-continuation
 * user turn, so the transcript it exchanged stays out of the request.
 */
test("continuity: an explicit Continue replays the resumed reply's transcript, and only that reply's", async () => 
{
  const root = workspace({ "a.ts": A_BODY, "b.ts": B_BODY })
  try 
{
    const { held } = await priorActivity(root)
    const measurement = await probe(root, held, { role: USER, content: CONTINUE_PROMPT, prompt: CONTINUE_PROMPT }, true, "continue")
    report(measurement)

    assert.strictEqual(isContinuationText(CONTINUE_PROMPT), true, "the Continue prompt is a continuation")
    assert.ok(measurement.continuing, "the host treats it as resuming")
    assert.ok(measurement.toolMessages > 0, "the resumed reply's tool steps are sent as the model saw them")
    assert.strictEqual(measurement.wholeA, false, "the earlier operation's transcript is not replayed: continuedIndexes stops at the first real request")
    assert.strictEqual(measurement.notesHeader, false, "the resumed reply's notes are not duplicated by the notes header, because its steps are sent instead")
    assert.ok(measurement.wholeB, "the resumed reply's result body is replayed whole, as the model saw it")
    assert.strictEqual(measurement.observation, false, "no store reference is sent: a reference appears only where compaction replaced a body")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 4. Pause and resume.
 *
 * A paused task is resumable, so the resumed message is a continuation and the reply's tool steps are replayed. The
 * transcript is preserved across the pause; nothing about the pause reduces it.
 */
test("continuity: pause then resume carries the reply's tool steps, because a paused task is resumable", async () => 
{
  const root = workspace({ "a.ts": A_BODY, "b.ts": B_BODY })
  try 
{
    const { held } = await priorActivity(root)
    const paused = withMeta(held, { task: { operationId: "op-paused", state: "paused" } })
    const resumed = isContinuationText(CONTINUE_PROMPT) && isResumableReply(paused[paused.length - 1])
    const measurement = await probe(root, paused, { role: USER, content: CONTINUE_PROMPT, prompt: CONTINUE_PROMPT }, resumed, "pause-resume")
    report(measurement)

    assert.strictEqual(resumed, true, "a paused reply is resumable, so the resumed message is a continuation")
    assert.ok(measurement.toolMessages > 0, "the reply resumes with its own calls and results")
    assert.ok(measurement.headB, "the reply's activity is carried in full, not reduced to notes")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 5. Reload and resume.
 *
 * After a reload the host hands back the conversation it persisted, so the tool transcript the reply recorded is
 * restored with it. A resumed request built from that restored conversation is the same shape as a pause and resume:
 * the reload is not a second, separate reduction.
 */
test("continuity: reload then resume is the same shape as pause and resume, built from the restored conversation", async () => 
{
  const root = workspace({ "a.ts": A_BODY, "b.ts": B_BODY })
  try 
{
    const { held } = await priorActivity(root)
    const paused = withMeta(held, { task: { operationId: "op-paused", state: "paused" } })
    // What a reload hands back: the conversation as the host persisted it, rebuilt from storage.
    const restored = structuredClone(paused)
    const resumed = isContinuationText(CONTINUE_PROMPT) && isResumableReply(restored[restored.length - 1])

    const afterPause = await probe(root, paused, { role: USER, content: CONTINUE_PROMPT, prompt: CONTINUE_PROMPT }, resumed, "pause-resume-5")
    const afterReload = await probe(root, restored, { role: USER, content: CONTINUE_PROMPT, prompt: CONTINUE_PROMPT }, resumed, "reload-resume")
    report(afterPause)
    report(afterReload)

    assert.strictEqual(resumed, true, "the persisted paused task is still resumable after a reload")
    assert.ok(afterReload.toolMessages > 0, "the restored transcript is replayed")
    assert.strictEqual(afterReload.chars, afterPause.chars, "a reload changes nothing about what the request carries")
    assert.strictEqual(afterReload.headB, true, "the reply's activity survives the reload in full")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 6. A follow-up after a successful operation.
 *
 * A completed reply is not resumable, so both an ordinary question and a typed "continue" take the ordinary path and
 * the reply's tool history is reduced to clipped notes. The exclusion follows from the reply's terminal state, not from
 * what the user asked next.
 */
test("continuity: a follow-up after a completed operation takes the ordinary path, even when typed as a continuation", async () => 
{
  const root = workspace({ "a.ts": A_BODY, "b.ts": B_BODY })
  try 
{
    const { held } = await priorActivity(root)
    const completed = withMeta(held, { stopped: false })
    const resumable = isResumableReply(completed[completed.length - 1])
    const question = await probe(root, completed, FOLLOW_UP, false, "after-completion")
    const typed = await probe(root, completed, { role: USER, content: "continue", prompt: "continue" }, isContinuationText("continue") && resumable, "typed-continue")
    report(question)
    report(typed)

    assert.strictEqual(resumable, false, "a completed reply is not resumable, so a typed continuation is not one")
    assert.strictEqual(typed.continuing, false, "typed continue after a completed reply takes the ordinary path")
    assert.strictEqual(question.toolMessages, 0, "the completed reply's tool history is not sent")
    assert.strictEqual(typed.toolMessages, 0, "and neither is it sent when the message is typed as a continuation")
    assert.strictEqual(question.headA, false, "the earlier operation is excluded")
    assert.strictEqual(question.observation, false, "nothing left out is recoverable from what is sent")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 7. Context management receives no indication that history was left out.
 *
 * The accounting is built from what the request holds. Content dropped before the request is assembled leaves no
 * record: the statistics count the requests and the compactions that ran, and never report that a reply's tool
 * history was excluded on the way in. Compaction cannot recover what was never admitted.
 */
test("continuity: the context accounting never reports history excluded before the request was assembled", async () => 
{
  const root = workspace({ "a.ts": A_BODY, "b.ts": B_BODY })
  try 
{
    const { held } = await priorActivity(root)
    const measurement = await probe(root, held, FOLLOW_UP, false, "accounting")
    report(measurement)

    assert.strictEqual(measurement.planned, 1, "the request was planned once, as one dispatched request")
    assert.strictEqual(measurement.compactions, 0, "no compaction ran, because nothing was admitted that needed compacting")
    // The conversation holds both bodies; the planned request holds neither. Nothing in the accounting bridges them.
    assert.strictEqual(measurement.headA, false, "the excluded history is absent from the request")
    assert.ok(JSON.stringify(held).includes(A_BODY), "yet the conversation the host holds still carries it")
    assert.strictEqual(measurement.observation, false, "so no reference names the excluded evidence anywhere in the provider-bound context")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 8. A reply interrupted by a reload.
 *
 * The reload persistence writes the reply being written with its UI steps and a stopped meta: it had not been
 * delivered, so it carries no tool notes and no transcript. That reply is resumable, so the resumed request is a
 * continuation - but there is no transcript to replay and no notes to carry, so the request says nothing at all about
 * the work that reply had already done. This is the one path where the exclusion is total.
 */
test("continuity: a reply interrupted by a reload carries no record of the work it had done", async () => 
{
  const root = workspace({ "a.ts": A_BODY, "b.ts": B_BODY })
  try 
{
    const { held } = await priorActivity(root)
    // The shape ConversationHistory.persistBeforeReload writes for the reply a reload interrupted.
    const interrupted: ChatCompletionMessage = {
      role: ASSISTANT,
      content: "I read b.ts.",
      toolSteps: [{ id: "s1", name: "read_file", summary: "read b.ts", status: "done", output: B_BODY }],
      meta: { stopped: true }
    }
    const conversation: ChatCompletionMessage[] = [{ role: USER, content: "Read b.ts.", prompt: "Read b.ts." }, interrupted]
    const resumed = isContinuationText(CONTINUE_PROMPT) && isResumableReply(interrupted)
    const measurement = await probe(root, conversation, { role: USER, content: CONTINUE_PROMPT, prompt: CONTINUE_PROMPT }, resumed, "reload-interrupted")
    report(measurement)

    assert.strictEqual(resumed, true, "the interrupted reply is resumable, so the resumed message is a continuation")
    assert.strictEqual(measurement.toolMessages, 0, "no tool steps are replayed: the persisted reply carries none")
    assert.strictEqual(measurement.headB, false, "nor is its activity carried as notes: none were recorded for it")
    assert.strictEqual(measurement.notesHeader, false, "so the request does not say what the reply's tools did")
    assert.strictEqual(measurement.observation, false, "and nothing left out is recoverable from what is sent")
    // The same reply delivered normally carries its history, which is what the reload save omits.
    const delivered = await probe(root, held, { role: USER, content: CONTINUE_PROMPT, prompt: CONTINUE_PROMPT }, true, "delivered")
    report(delivered)
    assert.ok(delivered.headB, "a reply that was delivered carries its activity, so the omission belongs to the reload save")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})