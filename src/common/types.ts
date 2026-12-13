import { ReactNode } from "react"
import { ChatCompletionMessageParam } from "fluency.js"
import { InlineCompletionItem, InlineCompletionList } from "vscode"

import type { WorkspaceSearchReport } from "./messaging/protocol"
import { ALL_BRACKETS } from "./constants"
import { CodeLanguageDetails } from "./languages"

export interface PrefixSuffix {
  prefix: string
  suffix: string
}

export interface LanguageType {
  language: CodeLanguageDetails
  languageId: string | undefined
}

export interface ClientMessage<
  T = string | boolean | ChatCompletionMessage[],
  Y = unknown
> {
  data?: T
  meta?: Y
  type?: string
  key?: string
}

export type ClientMessageWithData = ClientMessage<string | boolean> &
  ClientMessage<ChatCompletionMessage[]> &
  ClientMessage<GithubPullRequestMessage>

export interface ServerMessage<T = unknown> {
  type: string
  data: T
}

export interface GithubPullRequestMessage {
  owner: string
  repo: string
  number: number
}

export interface ImageAttachment {
  data: string
  type: string
  id?: string
}

export type ChatCompletionMessage = ChatCompletionMessageParam & {
  id?: string
  /** Logical live operation identity; presentation-only and absent on stored legacy replies. */
  operationId?: string
  /** The user's original wording, kept distinct from the executed prompt when refinement is accepted. */
  originalPrompt?: string
  /** Hidden reasoning a backend streams alongside the answer; kept for the next request only. */
  reasoning?: string
  /** OpenAI-compatible reasoning field used when a local backend expects it. */
  reasoning_content?: string
  /** Native tool calls returned by the model, before they are turned into the workspace's call shape. */
  tool_calls?: Array<{
    id: string
    type: "function"
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
  images?: ImageAttachment[] | string[]
  /**
   * How `content` is written. Set to "markdown" for messages sent from the
   * Markdown composer; messages without it hold HTML from the older composer
   * and are converted where they are read, never rewritten in storage.
   */
  contentFormat?: "markdown"
  mentions?: MentionType[]
  /**
   * The workspace chunks that were searched out for this reply, kept with
   * the message so a saved conversation still shows its sources. Never
   * sent to the model: `buildChatTurn` builds the API shape from scratch.
   */
  context?: WorkspaceSearchReport
  /**
   * What the model was sent for this turn, when a feature shows the user
   * something shorter (a template's name and the selection, a command's
   * question without the code it attached). Kept with the message so a
   * follow-up sends the same conversation the model already answered.
   */
  prompt?: string
  /** How a reply came about; shown under it, never sent to the model. */
  meta?: ReplyMeta
  /** The tools the model used for this reply, shown above it; never sent to the model. */
  toolSteps?: ToolStepView[]
  /** The reasoning the provider streamed for this reply, one entry per round; shown, never sent back. */
  reasoningRounds?: ReasoningRoundView[]
  /**
   * What those tools were asked and returned, cut to size. Not shown; the
   * next turn sends it along with the user's question, so a follow-up
   * ("now the same in the other file") has what this reply worked from.
   */
  toolNotes?: string
  /**
   * The messages the reply's tool steps sent and received, in order, before its final text: the calls and their
   * results as the model saw them. Kept with the reply so a Continue sends them back, not a summary of them.
   * Never shown.
   */
  toolTranscript?: ChatCompletionMessage[]
  /**
   * The files agent mode changed while writing this reply, with what it
   * takes to undo them; shown under it, never sent to the model.
   */
  changes?: ReplyChangesView
}

/** One round of provider reasoning, as a reply keeps it. */
export interface ReasoningRoundView {
  id: string
  text: string
  /** Finished normally; an interrupted round has no completed duration. */
  complete: boolean
  /** When this round started; used only for the live operation timer. */
  startedAtMs?: number
  /** Only when both ends of the round were seen. */
  durationMs?: number
  /** How much of the reply's text was written when the round opened; see `ToolStepView.at`. */
  at?: number
  /** Arrival order among the reply's reasoning rounds and tool steps; see `ToolStepView.order`. */
  order?: number
}

/** A file agent mode changed during a reply, as the chat lists it. */
export interface FileChangeView {
  /** Relative to the workspace root, with `/`. */
  path: string
  status: "modified" | "created" | "deleted"
  added: number
  removed: number
  /** Put back as it was before the reply. */
  undone?: boolean
  /** Accepted as the reply's change; kept visible for comparison and evidence. */
  accepted?: boolean
  /** No copy was kept (binary, or too large), so it cannot be undone from the chat. */
  noUndo?: boolean
}

/** What one reply changed, by the id its copies are kept under. */
export interface ReplyChangesView {
  id: string
  files: FileChangeView[]
}

export type ToolDeliveryStatus = "complete" | "partial" | "omitted"
export type ToolTruncationStage =
  | "source_line_limit"
  | "per_result_cap"
  | "context_compaction"
  | "evidence_retention"
  | "display"

export interface ToolLineRange {
  startLine: number
  endLine: number
  totalLines: number
}

export interface ToolLineFragment {
  line: number
  startChar: number
  endChar: number
  totalChars: number
  contentHash: string
}

/**
 * §4.2 completeness contract. Three independent questions: what the tool produced,
 * what the host actually received, and what the store still holds. Additive on
 * ToolResultIntegrity, so every existing consumer keeps reading the same fields.
 */
export type CaptureCompleteness = "complete" | "partial" | "not_captured" | "excluded"
export type StorageCompleteness = "complete" | "partial" | "evicted" | "inaccessible" | "unknown"
/** Which stream a completeness statement is about; "output" is the non-command default. */
export type ResultStream = "stdout" | "stderr" | "terminal" | "payload" | "output"
export type ResultGapReason = "capture_limit" | "storage_limit" | "eviction" | "redaction" | "failure" | "inaccessible" | "not_captured"

export interface ResultCapture {
  originalBytes: number
  capturedBytes: number          // what the host actually received
  storedBytes: number            // what the database holds (post-redaction where policy applies)
  redaction: "none" | "applied" | "excluded_by_policy"
  encoding: "utf8" | "bytes" | "mixed"
}

export interface ResultGap {
  stream: ResultStream
  reason: ResultGapReason
  fromByte?: number              // where coverage stops
  toByte?: number
}

export interface DeliveryCoverage {
  stream: ResultStream
  ranges: { fromByte: number; toByte: number }[]   // retained coverage, in order
  deliveredRanges?: { fromByte: number; toByte: number }[]
}

/**
 * §4.8 execution lifecycle, frozen here for Stage 10. The stored form adds the two
 * states no executed process can hold: a completed one-shot run and a call refused before execution.
 */
export type ExecutionState = "accepted" | "queued" | "starting" | "running" | "exited" | "failed_to_start" | "cancelled" | "timed_out" | "lost" | "unknown"
export type StoredExecutionState = ExecutionState | "completed" | "refused"
export type TerminationReason = "exit" | "signal" | "timeout" | "cancel" | "lost" | "spawn_error"
export type CaptureMode = "pipes" | "pty" | "terminal_merged" | "unknown" | "not_applicable"

export interface ToolResultIntegrity {
  status: ToolDeliveryStatus
  requested?: {
    kind: "whole_file" | "range" | "line" | "line_fragment" | "other"
    range?: { startLine: number; endLine: number }
    lineFragment?: ToolLineFragment
  }
  selected?: ToolLineRange
  delivered?: ToolLineRange
  source?: {
    kind: "file"
    path: string
    contentHash: string
    totalLines: number
  }
  truncation?: {
    stage: ToolTruncationStage
    reason: string
    omittedChars?: number
    omittedLines?: number
    nextStartLine?: number
    nextCharStart?: number
  }
  rawChars?: number
  deliveredChars?: number
  /** Measured bytes for this result: produced, received, held; never inferred. */
  capture?: ResultCapture
  /** Where coverage stops and why, per stream. */
  gaps?: ResultGap[]
  /** Retained coverage in order, when a result reaches the model in pieces. */
  coverage?: DeliveryCoverage[]
  /** The observation this result is an account of (§4.1). Written only when there is a real one, and it conveys no permission (Rule 7). */
  observationId?: string
}

export interface ToolCallPreparationView {
  toolName: string
  toolCallTokens?: number
  processingRate?: number
  /** Partially or fully streamed native argument text, kept for inspection. */
  arguments?: string
}

/** Presentation severity for a completed tool result; it does not replace failed/execution lifecycle state. */
export type ToolResultSeverity = "success" | "warning" | "error"

/** One tool call as the chat shows it: collapsed to a line, open to what went in and came out. */
export interface ToolStepView {
  id: string
  name: string
  /** Tool-call generation telemetry associated with this call, when the provider supplied it. */
  preparation?: ToolCallPreparationView
  /** What it did, in a line: "searched for `foo` · 3 matches". */
  summary: string
  args?: Record<string, string>
  /** What the model was given back, kept whole up to the largest result it is given. */
  output?: string
  /** Structured lifecycle metadata for the observation the model received. */
  integrity?: ToolResultIntegrity
  /** Reusable presentation severity: warnings are incomplete or uncertain, while errors remain genuine failures. */
  severity?: ToolResultSeverity
  /** The recorded observation this step's result is an account of, when the host recorded one or a retrieval answered from one. */
  observationId?: string
  /** Characters of the output that were cut before being kept; the full output was never stored. */
  outputOmitted?: number
  /** Characters of the arguments (all of them together) that were cut before being kept. */
  argsOmitted?: number
  /** `stopped`: the reply was stopped while the tool was running or waiting. */
  status: "preparing" | "running" | "waiting" | "done" | "failed" | "skipped" | "stopped"
  /** For a step waiting on the user: the command that would run, or the change that would be made. */
  command?: string
  /** What the user is asked to approve: a shell command, or a change with no diff to review (a rename, a delete). */
  approval?: "command" | "change"
  /** Stable tool-step identity for deduplicating an approval notification. */
  approvalRequestId?: string
  /** Destructive change authorization key, when approval is for a change rather than a shell command. */
  operation?: "remove" | "move" | "rename" | "delete-recreate"
  resource?: string
  /**
   * How much of the reply's text (thinking left out) was written when the
   * step started, so the chat shows it at that point in the reply rather
   * than above it. Missing on steps saved before this was kept.
   */
  at?: number
  /**
   * When the step arrived, against the reasoning rounds and other steps of the
   * same reply. Steps (and rounds) with the same `at` are told apart by this.
   * Missing on activity saved before this was kept.
   */
  order?: number
  /** Authoritative lifecycle timestamps for the unified live-operation presentation. */
  startedAtMs?: number
  endedAtMs?: number
  /** A running command the user can stop on its own, leaving the reply to carry on. */
  stoppable?: boolean
  /** A waiting command that cannot be set to always run: the team asks for every command. */
  noAlways?: boolean
  /** A waiting call to an MCP server's tool (`server/tool`): Always run keeps the tool, not the call. */
  mcpTool?: string
  /**
   * Not a tool: a message the user sent while the reply worked, which the
   * model read at this point; `summary` is what they wrote.
   */
  said?: boolean
}

/** What moriarty knows about how one reply was produced. */
/**
 * Why an execution ended without delivering its answer, recorded on the message that reports it so the
 * export and the transcript agree. Each field is bounded text or an identifier, never a withheld reply.
 */
export interface ExecutionDiagnostic {
  /** `stalled`: the watchdog or budget ended it. `delivery_rejected`: the answer was withheld and not retried. `failed` and `cancelled` are the other outcomes. */
  outcome: "stalled" | "delivery_rejected" | "failed" | "cancelled"
  conversationId: string
  /** The intent plan the execution belonged to, when there was one. */
  planId?: string
  /** The reconciliation state the workflow ended in. */
  reconciliation?: string
  /** The delivery verdict that rejected the answer, and its detail. */
  verdict?: string
  verdictDetail?: string
  /** True when the generated answer was discarded rather than shown. */
  answerWithheld?: boolean
  /** The exact reason the execution stopped, including the corrective instruction. */
  reason: string
  /** The corrective instruction the delivery gate gave for the rejected answer. */
  correction?: string
}

/** A reply's task after the user paused it (continuable) or stopped it (closed). */
export interface ReplyTask {
  /** Absent on a legacy reply that was stopped before tasks were recorded. */
  operationId?: string
  state: "paused" | "stopped"
}

export type InferencePhase =
  | "connecting"
  | "queued"
  | "prefilling"
  | "thinking"
  | "generating-response"
  | "generating-tool-call"
  | "waiting-for-telemetry"
  | "waiting-for-provider-output"
  | "waiting-for-tool-acknowledgement"
  | "automatic-retry"
  | "reconnecting"
  | "timeout"
  | "completed"
  | "cancelled"
  | "failed"

export type LiveOperationKind =
  | "prefill"
  | "thinking"
  | "response-generation"
  | "tool-call-generation"
  | "tool-execution"
  | "context-compaction"
  | "waiting"
  | "processing"

/**
 * Presentation data for one live chat operation. Optional fields are omitted
 * unless the operation supplies real telemetry or lifecycle information.
 */
export interface LiveOperationStatusData {
  operationId: string
  kind: LiveOperationKind
  /** A Codicon class name or icon name; the widget adds the `codicon` base class. */
  icon: string
  name: string
  description?: string
  startedAtMs?: number
  endedAtMs?: number
  elapsedMs?: number
  currentTokens?: number
  totalTokens?: number
  processingRate?: number
  progressPercentage?: number
  estimatedTimeRemainingMs?: number
  additionalStatus?: readonly string[]
  details?: string
}

/** Live inference status sent to the chat. Historical reply metadata never uses this shape. */
export interface InferenceProgressView {
  requestId?: string
  providerId?: string
  modelId?: string
  slotId?: string
  startedAtMs?: number
  elapsedMs?: number
  endedAtMs?: number
  phase: InferencePhase
  processedPromptTokens?: number
  totalPromptTokens?: number
  cachedPromptTokens?: number
  reasoningTokens?: number
  generatedOutputTokens?: number
  toolCallTokens?: number
  toolCallName?: string
  toolCallNames?: readonly string[]
  toolCallPreparations?: readonly { id: string; name: string; arguments: string }[]
  processingRate?: number
  lastConfirmedProgressMs: number
  lastProviderCommunicationMs: number
  telemetryAvailable: boolean
  telemetryFresh: boolean
  completion: "active" | "completed" | "cancelled" | "failed"
  providerError?: string
  /** Reconnection attempt number while recovering a lost connection. */
  reconnectionAttempt?: number
  /** Milliseconds until the next reconnection attempt begins. */
  reconnectionNextAttemptMs?: number
  /** The actual underlying transport failure during reconnection. */
  reconnectionError?: string
}

export interface PrefillProgressConfig {
  fillColor: string
  fillOpacity: number
}

export interface ReplyMeta {
  model?: string
  /** The provider's label, or the teammate's machine for a team pool. */
  provider?: string
  durationMs?: number
  /** Only when the backend reported it; never estimated. */
  completionTokens?: number
  /**
   * Tokens the reply's largest request came to, as the backend counted
   * it: how much of the model's context the conversation now takes.
   */
  promptTokens?: number
  /** Tokens the model's context holds, when its server says. */
  contextWindow?: number
  /** The user stopped it before the model finished. */
  stopped?: boolean
  /**
   * The reply is shown without having passed its check: the delivery check rejected it, or the
   * user stopped it before the check ran. `detail` is the check's verdict, bounded.
   */
  unverified?: { reason: "delivery" | "stopped"; detail?: string }
  /**
   * The task the reply belongs to, once the user has paused or stopped it. A paused task can be
   * continued; a stopped one is closed for good. Replies without it are plain stops.
   */
  task?: ReplyTask
  /** Agent mode used every tool step the reply had, so the work may be unfinished. */
  outOfSteps?: boolean
  /**
   * Why an execution ended without delivering its answer. Bounded: the reason and verdict
   * text only, never a withheld model reply.
   */
  execution?: ExecutionDiagnostic
  /**
   * How the reply's generation ended when it did not complete normally. `failed` is a provider or
   * engine that stopped on its own, even when part of the answer was written first: without this,
   * a reply that ended in a failure reads as a completed one.
   */
  ended?: { outcome: "completed" | "failed" | "cancelled"; reason?: string }
  /**
   * Credentials the secret shield replaced with placeholders before the
   * request left the machine: kinds and counts, never the values.
   */
  withheld?: { kind: string; label: string; count: number }[]
  /**
   * The project's instructions for agents that agent mode followed:
   * `AGENTS.md` at the root (or the file read in its place), then each
   * folder's as the tools reached it. Relative paths.
   */
  instructions?: string[]
}

export interface Conversation {
  id?: string
  title?: string
  /** Provider and model bound to this conversation by automatic or manual selection. */
  providerId?: string
  modelName?: string
  modelSelectionMode?: "manual" | "automatic"
  agentSelection?: import("./agents").AgentSelection
  messages: ChatCompletionMessage[]
  /** Set by features that name the conversation themselves (reviews). */
  pinnedTitle?: boolean
  /** Unix ms of the last save; absent on conversations from older builds. */
  updatedAt?: number
}

export const Theme = {
  Light: "Light",
  Dark: "Dark",
  Contrast: "Contrast"
} as const

export interface DefaultTemplate {
  systemMessage?: string
}

export interface TemplateData
  extends Record<string, string | undefined | null> {
  code?: string
  systemMessage?: string
  language?: string
  osName?: string
  defaultShell?: string | null
  homedir?: string
  cwd?: string
}

export interface FimTemplateData extends Record<string, string | undefined> {
  context: string
  fileName: string
  prefix: string
  suffix: string
  /** Defaults to fim-system.hbs (or system.hbs) when left out. */
  systemMessage?: string
}

export interface ChatTemplateData {
  systemMessage?: string
  role: string
  messages: ChatCompletionMessage[]
  code: string
  language?: string
}

export type ThemeType = (typeof Theme)[keyof typeof Theme]

/** A neighbouring file (or a window of one) included in a FIM prompt. */
export interface FimContextFile {
  /** Workspace-relative path, used as the label in the prompt. */
  name: string
  text: string
}

export interface FimPromptTemplate {
  /** Other files to show the model before the current one. */
  contextFiles: FimContextFile[]
  /** Comment line(s) naming the language and file, placed just before the prefix. */
  header: string
  prefixSuffix: PrefixSuffix
  language?: string
  /** Workspace-relative path of the file being completed. */
  fileName: string
  /** Workspace name, used by repository-level templates. */
  repoName: string
}

export interface ApiProviders {
  [key: string]: { fimApiPath: string; chatApiPath: string; port: number }
}

export type Bracket = (typeof ALL_BRACKETS)[number]

export interface UiTabs {
  [key: string]: JSX.Element
}

export interface ApiModel {
  parent_model: string
  format: string
  family: string
  parameter_size: string
  digest: string
  model: string
  modified_at: string
  name: string
  size: number
}

export interface ApiModels {
  models: ApiModel[]
}

/** What one provider in the bundled model catalogue advertises. */
export interface ModelCatalogueEntry {
  models: string[]
  supportsStreaming?: boolean | string[]
}

/** The bundled catalogue, keyed by provider id. */
export type ModelCatalogue = Record<string, ModelCatalogueEntry>

export type ResolvedInlineCompletion =
  | InlineCompletionItem[]
  | InlineCompletionList
  | PromiseLike<
      InlineCompletionItem[] | InlineCompletionList | null | undefined
    >
  | null
  | undefined

export interface InteractionItem {
  keyStrokes: number | null | undefined
  lastVisited: number
  name: string | null | undefined
  sessionLength: number
  visits: number | null | undefined
  isOpen: boolean
  relevanceScore?: number | null | undefined
  activeLines: {
    line: number
    character: number
  }[]
}

export interface MoriartyProvider {
  apiHostname?: string
  apiKey?: string
  apiPath?: string
  apiPort?: number
  apiProtocol?: string
  /** Copilot transport selection. Auto prefers the SDK and can use LM only before a request starts. */
  copilotTransport?: "auto" | "sdk" | "lm"
  /** SDK context tier when the selected model advertises tiered context. */
  copilotContextTier?: "default" | "long_context"
  /** Automatically choose the lowest-cost compatible Copilot model for a new chat session. */
  copilotAutoLowestCost?: boolean
  /** For `moriarty-p2p` providers: the public key of the paired device. */
  deviceId?: string
  features?: string[]
  fimTemplate?: string
  id: string
  label: string
  logo?: ReactNode
  modelName: string
  /** Responses reasoning budget for ChatGPT Plan requests. Unset uses the model default. */
  reasoningEffort?:
    | "none"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh"
    | "max"
  /** Explicit Auto means omit reasoning_effort even if endpoint discovery suggests a default. */
  reasoningEffortAuto?: boolean
  /**
   * Explicit reasoning token budget, for the providers that are asked for a
   * count rather than an effort word. Unset is Auto: nothing is asked for, so
   * the server decides how long the model may think.
   */
  reasoningBudgetTokens?: number
  provider: string
  repositoryLevel?: boolean
  type: string
}

export interface ChunkOptions {
  minSize: number
  maxSize: number
  overlap: number
}

export type Embedding = {
  embeddings: [number[]]
}

export type EmbeddedDocument = {
  content: string
  vector: number[] | undefined
  file: string
}

export type CategoryType =
  | "files"
  | "workspace"
  | "problems"
  | "git"
  | "terminal"
  | "symbols"
  | "selection"

export interface ContextItem {
  id: string;
  category: CategoryType;
  name: string;
  path: string;
}

export interface SelectionContextItem extends ContextItem {
  content: string;
  selectionRange: {
    startLine: number;
    startCharacter: number;
    endLine: number;
    endCharacter: number;
  };
}

/**
 * Anything that can sit in the workspace context list: a whole file, or a
 * selected range within one.
 */
export type AnyContextItem = ContextItem | SelectionContextItem;

export interface MentionType {
  name: string
  path: string
}

export interface GitHubPr {
  number: number
  title: string
  html_url: string
  draft?: boolean
  updated_at?: string
  user?: { login: string }
  head?: { ref: string }
}

export interface LMSEmbeddingItem {
  object: string
  embedding: number[]
  index: number
}

export interface LMSEmbeddingUsage {
  prompt_tokens: number
  total_tokens: number
}

export interface LMStudioEmbedding {
  object: string
  data: LMSEmbeddingItem[]
  model: string
  usage: LMSEmbeddingUsage
}

export interface ContextFile {
  name: string;
  path: string;
}

export * from "./types/todo"
