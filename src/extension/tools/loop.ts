/**
 * A chat client whose `chat()` lets the model use tools before it answers.
 * Everything above it (the streaming reply, the stop button, error
 * reporting) sees one ordinary stream: the model's prose, a line per tool
 * it used when the host wants those, then the answer.
 *
 * Two ways of calling: `native` sends the tools through the server's own
 * tool-calling, and falls back to `text` when the server or model refuses
 * them; `text` asks for calls written in the reply (see `protocol.ts`) and
 * works through anything that carries chat.
 *
 * The loop also keeps the conversation inside the model's context (see
 * `budget.ts`): each result is held to a share of it, and when a request
 * would not fit, the oldest results are trimmed first.
 *
 * Wrap the client `resolveInferenceProvider` returns, so tool results go
 * through the secret shield like the rest of the conversation.
 */
import { API_PROVIDERS, ASSISTANT, DEFAULT_AGENT_STEPS, OPEN_AI_COMPATIBLE_PROVIDERS, SYSTEM, USER } from "../../common/constants"
import { logger } from "../../common/logger"
import { HOSTED_PROVIDERS } from "../../common/provider-validation"
import {
  DEFAULT_OUTPUT_ALLOWANCE_TOKENS,
  parseOutputAllowance,
  positiveTokens,
  resolveOutputAllowance
} from "../../common/reasoning-budget"
import type { ToolResultIntegrity } from "../../common/types"
import {
  CooperativeReasoningInterrupt,
  CooperativeReasoningMonitor,
  DEFAULT_REASONING_INTERRUPTION_CONFIG,
  ReasoningInterruptionConfig,
  ReasoningInterruptionMetrics
} from "../chat/reasoning-interruption"
import type { CompactionTrigger, ContextDiagnosticsSink } from "../context/diagnostics"
import type { ProjectedSegment, ProjectionResult, ProjectorSettings } from "../context/projector"
import { resolveCompactionStrategy, targetPercentFor } from "../context/strategies"
import { diagnosticEvent } from "../diagnostics"
import {
  ChatChunk,
  ChatFinishReason,
  ChatMessage,
  ChatRequest,
  ChatToolCall,
  DEFAULT_REPETITION_CONFIG,
  InferenceClient,
  InferenceError,
  InferenceOptions,
  inferenceProgressSignature,
  InferenceProgressSnapshot,
  InferenceProgressTracker,
  isCancelled,
  isRepetition,
  isStrataRecoveryError,
    type RepetitionConfig,
    type RepetitionDetected,
    RepetitionRecoverySuspended,
    type RepetitionRecoveryPhase,
    type RepetitionReport,
} from "../inference"
import { hostedTakesTools } from "../inference/adapters/fluency"
import { isContextExhaustionError, isRetryableProviderFailure } from "../inference/errors"
import { createInferenceTrace, inferenceEvent } from "../inference/trace"
import { prunableOf } from "../todos/protected-intent"
import type { EvidenceProjectionFacts, SegmentKind } from "../todos/types"
import { QUERY_EVIDENCE_TOOL_NAME } from "../todos/types"

import { AbeParseSuccess, AbePolicy, AbeProfile, DEFAULT_ABE_POLICY, parseAbeDocument } from "./abe"
import { displayArguments } from "./arguments"
import { ContextCapacity, ContextDiagnostics, ContextPlan, fitFileResult, fitResult, fitResultDelivered, observedResultId, OUTPUT_TOKENS_SETTING, planContext, stripResultIntegrity, TokenEstimator, trimmedResult, withResultIntegrity } from "./budget"
import { buildBreakdown, FullRequestPayload, RequestBreakdown, RowChars } from "./context-breakdown"
import type { StoredResultReader } from "./evidence"
import { logToolFailure } from "./failure-log"
import { instructionsSection } from "./instructions"
import {
  displayableLength,
  FINAL_ANSWER_PROMPT,
  findToolCall,
  FoundCall,
  nameArguments,
  normalizeToolArgumentsForName,
  parseLenientJson,
  parseStrictJson,
  ToolCall,
  toolDefinition,
  toolInstructions,
  toolResultEnd,
  toolResultMessage
} from "./protocol"
import { compactGuidanceFor, type GuidanceAction, type GuidanceExecution, type GuidanceFacts } from "./response-guidance"
import { toolInstructionService } from "./tool-instructions"
import { ToolResult, WorkspaceTools } from "./workspace"

const GIT_BASH_FIRST_REFUSAL = "Use the git tool, 4head."

const modelVisibleToolResult = (result: ToolResult): string => result.output

const bashGitCommand = (expression: unknown): string | undefined =>
  {
    if (typeof expression !== "string") return undefined
    const run = expression.match(/^\s*bash\.run\s*\((.*)\)\s*$/s)
    if (!run) return undefined
    const body = run[1].trim()
    if (body.startsWith("{"))
    {
      try
      {
        const argument = JSON.parse(body) as { command?: unknown }
        return typeof argument.command === "string" ? argument.command : undefined
      }
      catch
      {
        return undefined
      }
    }
    if (/^("|'|\u{0022})/.test(body))
    {
      if (body.startsWith("\u{0022}"))
      {
        try
        {
          return JSON.parse(body) as string
        }
        catch
        {
          return undefined
        }
      }
      const quoted = body.match(/^'(.*)'\s*$/s)
      return quoted?.[1].replace(/\\'/g, "'")
    }
    return undefined
  }

export const isGitBashCommand = (expression: unknown): boolean =>
  {
    if (typeof expression !== "string") return false
    const command = bashGitCommand(expression) ?? expression
    const compact = command.trim().replace(/\\["']/g, "")
    return /(?:^|[;&|()]|\s)(?:[^\s]*\/)?git(?:\.exe)?(?=$|\s|[;&|])/i.test(compact)
  }

export const DEFAULT_MAX_STEPS = DEFAULT_AGENT_STEPS
/** Calls run from one native reply; a model that fans out wider is told which were left. */
const MAX_CALLS_PER_REPLY = 8
/** Image parts one tool result may carry into the conversation; overflow is named, never sent. */
const MAX_TOOL_IMAGES_PER_RESULT = 4
/** A result keeps at least this much of its output, whatever comes ahead of it. */
const MIN_RESULT_CHARS = 1000
/** The least of a fresh result kept when the context is tight; less is left out, with a notice saying so. */
const MIN_FRESH_CHARS = 400
/** The bound a compaction notice spends on retrieval guidance. It is kept well under MIN_FRESH_CHARS so that
 * leaving a result out is always cheaper than keeping it, and the notice cannot spend the room it reports. */
const NOTICE_GUIDANCE_CHARS = 100
/** Calls repeated in one reply, or requests in a row of calls that cannot be read, before the model is asked to answer. */
const MAX_REPEATED_CALLS = 3
const MAX_UNREADABLE_IN_A_ROW = 3
/** Default bounded tool-loop no-progress safeguard. Independently configurable and independent of maxSteps. */
export const DEFAULT_NO_PROGRESS_STEPS = 8
export const MIN_NO_PROGRESS_STEPS = 2
export const MAX_NO_PROGRESS_STEPS_SETTING = 100
/** Provider requests re-sent after a failure that showed the user nothing. */
const MAX_PROVIDER_RETRIES = 2
const PROVIDER_RETRY_DELAY_MS = 750

/** Why the host stopped one request, rather than the model finishing it. */
export type GenerationStopReason = "duration_limit" | "no_progress" | "output_limit"

/** Ends a request's stream. It carries the reason, so the stop is never read as a finished reply. */
export class GenerationStopped extends Error 
{
  constructor(readonly reason: GenerationStopReason, readonly limit: number) 
{
    super(`generation stopped: ${reason}`)
    this.name = "GenerationStopped"
  }
}

export interface GenerationLimits {
  /** Longest one request may run, in seconds; 0 turns the limit off. */
  maxDurationSeconds: number
  /** Confirmed-progress inactivity, in seconds; 0 turns the limit off. */
  noProgressSeconds: number
  /**
   * Non-reasoning output tokens asked of the server for one request, held apart
   * from the reasoning budget; 0 keeps the server's own limit.
   */
  maxOutputTokens: number
  /**
   * True when the answer allowance is the operator's own explicit figure — a positive
   * whole number the setting asked for — rather than Auto or a default. An explicit
   * reservation is respected up to the room beside the smallest usable prompt and the
   * provider's stated output allowance; only an automatic reservation is held to the
   * sensible share of the window.
   */
  outputAllowanceExplicit?: boolean
}

export const NO_GENERATION_LIMITS: GenerationLimits = { maxDurationSeconds: 0, noProgressSeconds: 0, maxOutputTokens: 0, outputAllowanceExplicit: false }

/** Defaults for the `moriarty.chatInference*` settings, in whole seconds and tokens. */
export const GENERATION_LIMIT_DEFAULTS = { durationSeconds: 900, noProgressSeconds: 300, outputTokens: DEFAULT_OUTPUT_ALLOWANCE_TOKENS }
/** How often a running request is compared with its limits. */
const GENERATION_CHECK_MS = 1000

const wholeSetting = (value: number, fallback: number) =>
  Number.isSafeInteger(value) && value >= 0 ? value : fallback

/**
 * The limits one request is held to. `outputTokens` is the setting's answer
 * allowance: "auto", or a whole token count where `0` keeps the server's own
 * limit. Auto is resolved here against the reasoning budget the provider was
 * given, so what the loop reads is always a figure rather than a mode. The
 * reasoning budget is never folded into it: the two stay separate allocations.
 */
export const generationLimitsFrom = (
  settings: { durationSeconds: number; noProgressSeconds: number; outputTokens: unknown },
  reasoningBudgetTokens?: number
): GenerationLimits => 
{
  const parsed = parseOutputAllowance(settings.outputTokens)
  return {
    maxDurationSeconds: wholeSetting(settings.durationSeconds, GENERATION_LIMIT_DEFAULTS.durationSeconds),
    noProgressSeconds: wholeSetting(settings.noProgressSeconds, GENERATION_LIMIT_DEFAULTS.noProgressSeconds),
    maxOutputTokens: resolveOutputAllowance(parsed, positiveTokens(reasoningBudgetTokens)),
    // The setting's own answer travels beside the figure: a positive whole number is the
    // operator's explicit reservation; Auto and `0` are automatic calculations. The planner
    // holds an explicit figure only to genuine limitations, an automatic one to its share.
    outputAllowanceExplicit: typeof parsed === "number" && parsed > 0
  }
}

/** Tracks one request against its limits. The clock is injected, so the limits test without waiting. */
export class GenerationMonitor 
{
  private readonly started: number
  private lastConfirmedProgress: number

  constructor(
    private readonly limits: GenerationLimits,
    private readonly clock: () => number = Date.now,
    private readonly tracker?: InferenceProgressTracker
  ) 
{
    this.started = clock()
    this.lastConfirmedProgress = this.started
  }

  /** Whether any time limit applies, so a checking timer is needed. */
  get timed(): boolean 
{
    return this.limits.maxDurationSeconds > 0 || this.limits.noProgressSeconds > 0
  }

  /** Streaming fallback: only actual newly received content or activity calls this. */
  output(): void 
{
    this.lastConfirmedProgress = this.clock()
  }

  /** Structured prompt progress confirms progress only when a counter advances. */
  progress(processed: number, total: number, cached: number, timeMs: number): boolean 
{
    const changed = this.tracker?.applyPromptProgress({
      processed,
      total,
      cached,
      timeMs
    }) ?? false
    if (changed) this.lastConfirmedProgress = this.clock()
    return changed
  }

  /** Reasoning, response or tool-call fallback activity confirms real streaming activity. */
  activity(activity: "reasoning" | "response" | "tool-call", toolName?: string, toolNames?: readonly string[]): void 
{
    this.tracker?.fallbackActivity(activity, toolName, toolNames)
    this.output()
  }

  /** The limit this request has run past, if any. */
  exceeded(): GenerationStopped | undefined 
{
    const now = this.clock()
    const elapsedSeconds = (now - this.started) / 1000
    if (this.limits.maxDurationSeconds > 0 && elapsedSeconds >= this.limits.maxDurationSeconds) 
{
      return new GenerationStopped("duration_limit", this.limits.maxDurationSeconds)
    }
    const noProgressSeconds = (now - this.lastConfirmedProgress) / 1000
    if (this.limits.noProgressSeconds > 0 && noProgressSeconds >= this.limits.noProgressSeconds) 
{
      return new GenerationStopped("no_progress", this.limits.noProgressSeconds)
    }
    return undefined
  }
}

/** What the user is told when the host stopped a request. */
export const generationStopNotice = (stop: GenerationStopped): string => 
{
  switch (stop.reason) 
{
    case "duration_limit":
      return `Stopped: this request ran past its ${stop.limit} second limit before the model finished. Completed tool results are kept; continue to resume.`
    case "no_progress":
      return `Stopped: no confirmed inference progress was observed for ${stop.limit} seconds. Completed tool results are kept; continue to resume.`
    case "output_limit":
      return "Stopped: the model reached its output limit before finishing this reply. A tool call it was still writing was not run; continue to resume."
  }
}

export type ToolMode = "native" | "text"

/**
 * Servers reached through the OpenAI-compatible route, where `tools` goes
 * to the server as sent (a paired device's Ollama included: the request is
 * relayed to it untouched), OpenAI itself, and a team gateway. QVAC's
 * server has no tool-calling, and text-generation-webui's is patchy.
 */
const NATIVE_TOOL_KINDS = new Set<string>([
  ...Object.values(OPEN_AI_COMPATIBLE_PROVIDERS).filter(
    (kind) =>
      kind !== OPEN_AI_COMPATIBLE_PROVIDERS.Qvac &&
      kind !== OPEN_AI_COMPATIBLE_PROVIDERS.Oobabooga
  ),
  API_PROVIDERS.OpenAI,
  API_PROVIDERS.ChatGPTPlan,
  API_PROVIDERS.Copilot,
  // A gateway passes tools on to its backend; one from before it could
  // refuses the field by name, and the loop carries on in text.
  API_PROVIDERS.MoriartyRemote
])

/**
 * How to offer tools to a provider of this kind; `native` falls back to
 * text when refused. Hosted APIs go native when fluency.js can pass tools
 * to them (Anthropic, Gemini, Mistral, Groq, OpenRouter…).
 */
export const toolModeFor = (providerKind: string): ToolMode =>
  NATIVE_TOOL_KINDS.has(providerKind) ||
  (HOSTED_PROVIDERS.includes(providerKind) && hostedTakesTools(providerKind))
    ? "native"
    : "text"

/** One tool the model used, for the chat's steps, logs and the eval. */
export interface ToolStep {
  /** Unique within the reply; the same in `onToolStart` and `onStep`. */
  id: string
  index: number
  mode: ToolMode
  name?: string
  args?: Record<string, string>
  /** Set when the call could not be read. */
  parseError?: string
  summary: string
  /** What the model was given back. */
  output: string
  /** Structured completeness and provenance for the model-visible output. */
  integrity?: ToolResultIntegrity
  /** The observation this result is an account of: the one the host recorded for it, or the one a retrieval answered from. Only when there is a real one. */
  observationId?: string
  /** The tool refused or the call went wrong (a bad path, a failing command). */
  failed?: boolean
  /** Reusable presentation severity for completed results. */
  severity?: ToolResult["severity"]
  /** Characters of conversation sent for the request that asked for this call. */
  promptChars: number
}

/** A call about to run, for hosts that show it while it does. */
export interface ToolStart {
  id: string
  name: string
  args: Record<string, string>
}

/** What a reply's requests cost, as far as the server counted. */
export interface ToolLoopUsage {
  /** The largest prompt of the reply: how much of the context it came to use. */
  promptTokens?: number
  /** Every request's output together. */
  completionTokens?: number
  /** Authoritative current context usage reported by provider. */
  currentTokens?: number
  /** Authoritative context token limit reported by provider. */
  tokenLimit?: number
  /** Provider-reported system prompt token count. */
  systemTokens?: number
  /** Provider-reported conversation token count. */
  conversationTokens?: number
  /** Provider-reported tool-definition token count. */
  toolDefinitionsTokens?: number
  aiCredits?: {
    status?: string
    nanoAiu?: number
    totalNanoAiu?: number
  }
  premiumRequestCost?: number
  itemized?: Array<{
    model?: string
    tokenType: string
    tokenCount: number
    batchSize?: number
    costPerBatch?: number
  }>
}

export interface ToolLoopOptions {
  mode?: ToolMode
  /** Experimental shared ABE argument policy; JSON remains the default. */
  abe?: AbePolicy
  /** Effective model-facing ABE encoding instruction for this provider/model. */
  abeInstruction?: string
  /** Model name associated with this tool-loop request. */
  model?: string
  /** The provider kind the calls go to; named in the log of a failed call. */
  provider?: string
  maxSteps?: number
  /** Genuine tool-loop non-progress turns. Validation/recoverable execution failures do not set this unless the call is unchanged. */
  maxNoProgressSteps?: number
  /** Upper ceiling for one tool result kept in the model's context, after scaling by the context window. */
  maxResultChars?: number
  /**
   * The capacity the model's requests may use, asked before each request: a
   * local server knows only once the model is loaded. A bare number is taken
   * as given. Unknown leaves the conversation untrimmed.
   */
  contextWindow?(): Promise<number | ContextCapacity | undefined> | number | ContextCapacity | undefined
  /** Conversation identity for provider prompt-continuity diagnostics. */
  conversationId?(): string | undefined
  /** Experimental first Git-through-Bash refusal eligibility and consumption, scoped by conversation. */
  gitBashFirstRefusalConsumed?(conversationId: string): boolean
  consumeGitBashFirstRefusal?(conversationId: string): void | Promise<void>
  promptContinuityDiagnostics?: boolean
  /**
   * Whether the reply text carries a `> summary` line per call. On by
   * default; a host that shows the steps itself turns it off.
   */
  stepLines?: boolean
  /**
   * Asked of every request; dropped for the rest of the reply if the model
   * refuses it (models that do not reason).
   */
  reasoningEffort?: ChatRequest["reasoningEffort"]
  /**
   * How many tokens the model may think for, on the providers that are asked for
   * a count. Sent beside the answer's own allowance, never folded into it, and
   * reserved in the context plan on its own. Unset means the server decides.
   */
  reasoningBudgetTokens?: number
  /**
   * Current host state added to the system prompt of every request, not
   * kept in the conversation, so it stays fresh and never grows the history.
   */
  requestContext?(): Promise<string | undefined> | string | undefined
  /** Called before each call runs. */
  onToolStart?(start: ToolStart): void
  onStep?(step: ToolStep): void
  /** Called after a tool has really run, before its result is sent back to the model. Resolves to the observation id the host recorded for it, when it records one. */
  onToolResult?(call: ToolCall, result: ToolResult): void | Promise<string | void>
  /**
   * Stage 3: a read-only repeat answered from what the store already holds for it. The call is not run when the
   * record is still the one it would produce: same identity and arguments, same source version, same authorization
   * scope. Nothing is answered from content that was never stored. Undefined from the reader means the call has to
   * run, and a retrieval that cannot be answered is never presented as a result.
   */
  reuseStoredResult?: StoredResultReader
  /** Stop dispatching tools and inference after a controller has blocked mutations. */
  shouldStop?(): boolean
  /**
   * Called once per request with the characters it sends and what they are estimated to be in tokens,
   * and what each part of it is made of.
   */
  onRequest?(promptChars: number, step: number, mode: ToolMode, estimatedTokens: number, breakdown: RequestBreakdown): void
  /**
   * Called before each request with the messages and tool definitions it carries, as Moriarty built them.
   * Only set when the host wants the full request, since it can be large.
   */
  onRequestPayload?(step: number, payload: FullRequestPayload): void
  /** Called after each request the server counted, with the breakdown it was sent with. */
  onRequestCounted?(step: number, breakdown: RequestBreakdown, promptTokens: number): void
  /** Called after each request the server counted. */
  onUsage?(usage: ToolLoopUsage): void
  /** Called when native tool-calling, or the reasoning effort, was refused and the loop carried on without it. */
  onFallback?(reason: string, what: "tools" | "reasoning-effort" | "repetition"): void
  /** Whether this request targets a Strata endpoint. */
  strataRecovery?: boolean
  /** Redetect capacity and emit recovery status for a Strata engine interruption. */
  onStrataRecovery?(attempt: number): Promise<void> | void
  /** Thresholds the provider-independent repetition guard reads before each request. */
  repetition?(): RepetitionConfig
  /** What a pathological continuation measured, and whether the loop carried on after it. */
  onRepetition?(report: RepetitionReport): void
  /** Called when old results were trimmed so the next request fits. */
  onTrim?(results: number, estimatedTokens: number): void
  /** What became of a tool result's text on its way into the conversation, and into the next request. */
  onBudget?(entry: ResultBudget): void
  /** What one inference request was budgeted with, as counts and tokens; no content. */
  onContext?(entry: ContextDiagnostics): void
  /**
   * Stage 8: what one request carries, decided by the pure projector. Without it `fit()` trims exactly as
   * before; with it a body the projector decided against is replaced by its bounded reference inside its own
   * message, so every call keeps the result it produced and no decision runs a tool again.
   */
     project?(segments: ProjectedSegment[], settings: ProjectorSettings, context: { plan: ContextPlan; estimator: TokenEstimator; overheadChars: number; registeredTools?: readonly string[] }): ProjectionResult
  /** The settings `project` is called with. The host reads them; nothing here decides them. */
  projectorSettings?: ProjectorSettings | (() => ProjectorSettings)
  /** The configured estimation safety margin, as a whole percent of the context capacity; the documented default when absent. */
  estimationMarginPercent?: number
  /** Typed context diagnostics sink for this operation. Records are counts and durations only; they never carry prompt content and never feed the model's context. */
  contextDiagnostics?: ContextDiagnosticsSink
  /** The boundary's measured facts for a result this request carries, read at planning time; never assumed when absent. */
  projectionFacts?(observationIds: readonly string[]): Promise<Map<string, EvidenceProjectionFacts>> | Map<string, EvidenceProjectionFacts>
  /** The tools actually registered for this reply, so a message can name only one of them. */
  registeredTools?: readonly string[]
  /**
   * Stage 3: whether tool-produced image evidence is delivered to the model as image
   * parts beside its result. Default true; a host that knows the configured model has
   * no vision capability sets false, and the result text then says the image was
   * captured but not delivered. Images never enter the textual context as base64 either way.
   */
  deliverToolImages?: boolean
  /** Wait before re-sending a provider call that failed; tests shorten it. */
  providerRetryDelayMs?: number
  /** Reports a request the admission boundary refused, so the host can classify the operation as the boundary it reached rather than as a completed turn. */
  onContextRefusal?(detail: string): void
  /** Forces an existing context projection to compact immediately, for `/compact` or exhaustion recovery. */
  forceCompaction?(): boolean
  /**
   * Asked before each request after the first: messages the user sent
   * while the reply was working, handed over (and so taken) for the
   * model to read before its next step. A message never asked for, because
   * the model answered first, stays the host's to send as a turn of its own.
   */
  steering?(): string[]
  /** Called when the reply ended because it used every tool step it had, with the work maybe unfinished. */
  onOutOfSteps?(): void
  /** Limits on one request's duration, silence, and output, read before each request. */
  generationLimits?(): GenerationLimits
  /** Called when the host stopped a request; the reason is shown to the user in place of a finished reply. */
  onGenerationStop?(stop: GenerationStopped): void
  /** Live provider-independent inference progress for chat status and watchdog reporting. */
  onProgress?(progress: InferenceProgressSnapshot): void
  /** Live cooperative reasoning interruption settings from the project config. */
  reasoningInterruption?(): ReasoningInterruptionConfig
  /** Experiment metrics whenever a reasoning interruption is dispatched or a continuation settles. */
  onReasoningInterruption?(metrics: ReasoningInterruptionMetrics): void
  /**
   * Called when the reply ends, however it ends, with the calls made and
   * what they returned, cut to size: kept with the reply so the next turn
   * still has them. Undefined when no tool ran.
   */
  onNotes?(notes: string | undefined): void
  /**
   * Called when the reply ends, with the messages its tool steps exchanged, as the model saw them (untrimmed only
   * as far as the context budget required). Empty when no tool ran.
   */
  onTranscript?(messages: ChatMessage[]): void
  /** Called last, when the reply is over or was stopped. */
  onEnd?(): void
}

const clipTo = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}… (cut)` : text

const textOf = (content: ChatMessage["content"]): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part.type === "text" ? part.text : "")).join("\n")
      : ""

type NativeCall = { id: string; type: "function"; function: { name: string; arguments: string } }

const callsOf = (message: ChatMessage): NativeCall[] =>
  (message as { tool_calls?: NativeCall[] }).tool_calls ?? []

const charsOf = (messages: ChatMessage[]) =>
  messages.reduce(
    (sum, m) =>
      sum +
      textOf(m.content).length +
      callsOf(m).reduce((n, c) => n + c.function.name.length + c.function.arguments.length, 0),
    0
  )

const stableFingerprint = (value: unknown): string => 
{
  const text = typeof value === "string" ? value : JSON.stringify(value)
  let hash1 = 0x811c9dc5
  let hash2 = 0x9e3779b9
  for (let i = 0; i < text.length; i++) 
{
    const code = text.charCodeAt(i)
    hash1 = Math.imul(hash1 ^ code, 0x01000193)
    hash2 = Math.imul(hash2 ^ code, 0x85ebca6b)
  }
  return `${(hash1 >>> 0).toString(16).padStart(8, "0")}${(hash2 >>> 0).toString(16).padStart(8, "0")}`
}

export const promptContinuityFingerprint = (messages: ChatMessage[], tools: readonly unknown[]) =>
  stableFingerprint({
    messages: messages.map((message) => ({
      role: message.role,
      content: textOf(message.content),
      tool_calls: callsOf(message),
      tool_call_id: (message as { tool_call_id?: string }).tool_call_id
    })),
    tools
  })

/** The conversation with the tool section added to its system prompt. */
const withToolPrompt = (messages: ChatMessage[], section: string): ChatMessage[] => 
{
  const [first, ...rest] = messages
  if (first?.role === SYSTEM) 
{
    return [{ role: SYSTEM, content: `${textOf(first.content).trim()}\n\n${section}` }, ...rest]
  }
  return [{ role: SYSTEM, content: section }, ...messages]
}

/**
 * The conversation with the last request's instruction at its end: in the
 * user's turn when that is where it stops (a text-mode result), since
 * some servers refuse two user turns in a row; as a turn of its own after
 * a native tool result.
 */
const withClosingPrompt = (messages: ChatMessage[]): ChatMessage[] => 
{
  const final = messages[messages.length - 1]
  return final?.role === USER && typeof final.content === "string"
    ? [...messages.slice(0, -1), { ...final, content: `${final.content}\n\n${FINAL_ANSWER_PROMPT}` }]
    : [...messages, { role: USER, content: FINAL_ANSWER_PROMPT }]
}

const stepLine = (summary: string) => `> ${summary}\n\n`

/** How messages the user sent mid-reply reach the model, in its next request. */
export const steeringMessage = (said: string[]) =>
  [
    `While you were working, the user wrote${said.length > 1 ? " these messages" : ""}:`,
    ...said.map((text) => `\n${text}`),
    "\nTake that into account and carry on."
  ].join("\n")

/**
 * A reply with its tool calls taken out, for the last request, whose
 * calls are never run: the text before the first call, and each piece
 * of prose after one.
 */
const withoutCalls = (text: string, abe: AbePolicy = DEFAULT_ABE_POLICY): { lead: string; after: string[] } => 
{
  const pieces: string[] = []
  let rest = text
  for (let found = findToolCall(rest, true, abe); found; found = findToolCall(rest, true, abe)) 
{
    pieces.push(rest.slice(0, found.start))
    rest = rest.slice(found.end)
  }
  const [lead, ...after] = [...pieces, rest]
  return { lead: lead.trimEnd(), after: after.map((piece) => piece.trim()).filter(Boolean) }
}

/** What goes between text already shown and a step line, so each line is its own paragraph. */
const gapAfter = (shown: string) =>
  !shown.trim() || shown.endsWith("\n\n") ? "" : shown.endsWith("\n") ? "\n" : "\n\n"

/**
 * What a provider fallback says, named by what it fell back from. A repetition
 * recovery is not a refusal, so it must not be reported as one.
 */
export const describeFallback = (what: "tools" | "reasoning-effort" | "repetition", reason: string): string =>
{
  switch (what)
  {
    case "tools":
      return `refused native tool calls, using the text protocol: ${reason}`
    case "reasoning-effort":
      return `does not take a reasoning effort, carrying on without: ${reason}`
    case "repetition":
      return `repeated reasoning detected, retrying with the quarantined reasoning excluded: ${reason}`
  }
}

/** A refusal that names tools or function calling, as opposed to any other failure. */
const refusesNativeTools = (error: unknown) =>
  !isCancelled(error) &&
  error instanceof Error &&
  (/\btools?\b|function.?call/i.test(error.message) || /failed to parse grammar/i.test(error.message))

/** A model that does not take a reasoning effort, as opposed to one that will not mix it with tools. */
const refusesReasoningEffort = (error: unknown) =>
  !isCancelled(error) &&
  error instanceof Error &&
  /reasoning[._ ]?effort/i.test(error.message) &&
  !/function tools|\btools\b/i.test(error.message)

const cancelled = (reason?: unknown) =>
  new InferenceError("cancelled", "The request was cancelled.", { cause: reason })

/** Resolves after `ms`, or rejects as cancelled as soon as `signal` aborts. */
export const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => 
{
  if (signal?.aborted) return reject(cancelled(signal.reason))
  const onAbort = () => 
{
    clearTimeout(timer)
    reject(cancelled(signal?.reason))
  }
  const timer = setTimeout(() => 
{
    signal?.removeEventListener("abort", onAbort)
    resolve()
  }, ms)
  signal?.addEventListener("abort", onAbort, { once: true })
})

/**
 * Native arguments as the tools take them, or why they could not be read.
 * A server that passes the model's JSON on as it was written (llama.cpp,
 * vLLM) passes on its slips too, and they are mended the same way as in
 * a text call.
 */
type ArgumentParseResult = (ToolCall & { encoding: AbeParseSuccess["encoding"] | "malformed"; profiles: AbeProfile[] }) | { error: string; detail?: string; encoding: AbeParseSuccess["encoding"] | "malformed"; profiles: AbeProfile[] }

const parseArguments = (call: ChatToolCall, abe: AbePolicy = DEFAULT_ABE_POLICY): ArgumentParseResult => 
{
  if (!call.arguments.trim()) return { name: call.name, args: {}, encoding: "json", profiles: [] }
  const abeParsed = abe.enabled ? parseAbeDocument(call.arguments, abe) : undefined
  const abeMetadata = abeParsed && "encoding" in abeParsed
    ? { encoding: abeParsed.encoding, profiles: abeParsed.profiles }
    : abe.enabled ? { encoding: "malformed" as const, profiles: [] } : { encoding: "json" as const, profiles: [] }
  const parsed = call.name === "edit_lines"
    ? parseStrictJson(call.arguments, abe)
    : parseLenientJson(call.arguments, abe)
  if ("error" in parsed) return { error: "the arguments were not valid JSON", detail: parsed.error, ...abeMetadata }
  const { value } = parsed
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "the arguments were not an object", ...abeMetadata }
  const normalized = normalizeToolArgumentsForName(call.name, value)
  if ("error" in normalized) return { error: "the arguments were not valid for the tool", detail: normalized.error, ...abeMetadata }
  return {
    name: call.name,
    // Every value keeps the type the model sent it with: a boolean stays a
    // boolean, a number a number, an array an array. A null is kept as null so
    // that an explicit null still reads differently from an absent field.
    args: Object.fromEntries(Object.entries(normalized.args)),
    ...abeMetadata
  }
}

/** Characters of an unreadable call quoted back to the model, so it can see what went wrong. */
const MAX_QUOTED_CALL = 600

/**
 * What the model is told about a call it wrote that could not be read:
 * why, in the parser's words when it had some, what it wrote, and the
 * form that works.
 */
export const unreadableCallMessage = (pending: { error?: string; detail?: string; written?: string }, native: boolean) => 
{
  const why = `Your tool call could not be read: ${pending.error}${pending.detail ? ` (${pending.detail})` : ""}.`
  const written = pending.written?.trim()
  const quoted = written
    ? `\nYou wrote:\n~~~\n${written.length > MAX_QUOTED_CALL ? `${written.slice(0, MAX_QUOTED_CALL)}… (${written.length - MAX_QUOTED_CALL} more characters)` : written}\n~~~`
    : ""
  const form = native
    ? ""
    : "\nWrite it exactly like this, as JSON, with line breaks inside strings written as \\n:\n```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"src/index.ts\"}}\n```"
  return `${why}${quoted}${form}`
}

/** Whether `text` is JSON as written, or empty (no arguments). */
const strictJson = (text: string) => 
{
  if (!text.trim()) return true
  try 
{
    JSON.parse(text)
    return true
  }
 catch 
{
    return false
  }
}

const parsedOr = (json: string): unknown => 
{
  try 
{
    return JSON.parse(json)
  }
 catch 
{
    return {}
  }
}

/**
 * A native tool conversation said in plain messages: each call as the
 * text protocol writes it, each result as a user turn. For the one server
 * that will not take tool history without the tools declared beside it.
 */
export const flattenToolHistory = (messages: ChatMessage[]): ChatMessage[] => 
{
  const names = new Map<string, string>()
  const flat: { role: string; content: ChatMessage["content"]; own: boolean }[] = []
  const add = (role: string, content: string) => 
{
    const previous = flat[flat.length - 1]
    if (previous?.own && previous.role === role) previous.content = `${previous.content}\n\n${content}`
    else flat.push({ role, content, own: true })
  }
  for (const message of messages) 
{
    const calls = callsOf(message)
    if (message.role === ASSISTANT && calls.length) 
{
      for (const call of calls) names.set(call.id, call.function.name)
      add(
        ASSISTANT,
        [
          textOf(message.content).trim(),
          ...calls.map(
            (call) =>
              "```tool\n" +
              JSON.stringify({ name: call.function.name, arguments: parsedOr(call.function.arguments) }) +
              "\n```"
          )
        ]
          .filter(Boolean)
          .join("\n")
      )
    }
 else if (message.role === "tool") 
{
      const id = (message as { tool_call_id?: string }).tool_call_id ?? ""
      add(USER, toolResultMessage(names.get(id) ?? "tool", textOf(message.content)))
    }
 else 
{
      flat.push({ role: message.role, content: message.content, own: false })
    }
  }
  return flat.map(({ role, content }) => ({ role, content }) as ChatMessage)
}

/** A call the model made, in either mode, with what the conversation records of it. */
interface PendingCall {
  /** The native call as it goes back to the server; absent in text mode. */
  raw?: ChatToolCall
  call?: ToolCall
  error?: string
  /** What the parser said about the call's arguments, when they could not be read. */
  detail?: string
  /** The call exactly as the model wrote it, kept whether or not it could be read. */
  written?: string
}

/** One tool result's sizes and fate, in characters; no content. */
export interface ResultBudget {
  /** The call's invocation ID, as in the step stream: `${step}.${index}`. */
  id: string
  name: string
  /** What the tool returned. */
  original?: number
  /** What was sent into the conversation after the per-result cap. */
  serialized?: number
  /** What the conversation holds for it once the context was budgeted. */
  budgeted: number
  reason: "kept whole" | "per-result cap" | "older result trimmed" | "cut to remaining room" | "omitted: no room" | "replaced by an evidence reference" | "kept: evidence not recoverable"
  /** Non-negative tokens left under the window's limit when the request was budgeted; over-budget usage is reported separately. */
  remainingTokens?: number
  /** Whether the result's text is in the next request, rather than a notice in its place. */
  retained?: boolean
  /** Structured delivery state after this budget decision. */
  integrity?: ToolResultIntegrity
  /** The observation this result is an account of, when there is a real one. Sizes and ids only, never content. */
  observationId?: string
}

export const describeResultBudget = (entry: ResultBudget) =>
  [
    `Tool result ${entry.id} ${entry.name} · ${entry.reason}`,
    entry.original === undefined ? undefined : `original ${entry.original} chars`,
    entry.serialized === undefined ? undefined : `serialized ${entry.serialized}`,
    `budgeted ${entry.budgeted}`,
    entry.remainingTokens === undefined ? undefined : `remaining ${entry.remainingTokens} tokens`,
    entry.retained === undefined ? undefined : entry.retained ? "retained in next request" : "not retained",
    entry.observationId === undefined ? undefined : `observation ${entry.observationId}`,
    entry.integrity === undefined ? undefined : `delivery ${entry.integrity.status}`
  ]
    .filter(Boolean)
    .join(" · ")

/** A result in the conversation, so it can be trimmed later. */
interface ResultSlot {
  id: string
  message: number
  step: number
  name: string
  integrity?: ToolResultIntegrity
  rawIntegrity?: ToolResultIntegrity
  rawOutput?: string
  /** The observation this result is an account of, so a later repeat can be answered from it. */
  observationId?: string
  trimmed: boolean
  /** Left out of the conversation for lack of room, with a notice in its place. */
  omitted?: boolean
  /** A folder's instructions ahead of the output: kept when the output is trimmed. */
  preface?: string
  /** What follows the result in its message (the user's words mid-reply, in text mode): kept when it is trimmed. */
  after?: string
}

const toCapacity = (raw: number | ContextCapacity | undefined): ContextCapacity | undefined => 
{
  if (typeof raw === "number") 
{
    return raw > 0 ? { tokens: raw, source: "unspecified", confirmed: false, assumed: true, basis: "unspecified", considered: [] } : undefined
  }
  return raw && raw.tokens > 0 ? raw : undefined
}

export const assembleNativeToolCallFragments = (
  toolCalls: ChatToolCall[] | undefined
): ChatToolCall[] => 
{
  const assembled: ChatToolCall[] = []
  for (const fragment of toolCalls ?? []) 
{
    const existing = fragment.id
      ? assembled.find((call) => call.id === fragment.id)
      : undefined
    if (existing) 
{
      if (existing.name === fragment.name && existing.arguments === fragment.arguments) continue
      existing.name += fragment.name
      existing.arguments += fragment.arguments
    }
 else 
{
      assembled.push({ ...fragment, name: fragment.name, arguments: fragment.arguments })
    }
  }
  return assembled
}

class ToolLoop 
{
  private readonly _logicalRequestId = createInferenceTrace().operationId
  private _mode: ToolMode
  private _effort: ChatRequest["reasoningEffort"]
  /** The reasoning allocation this reply asks for, when the provider is asked for a count. */
  private _reasoningBudget: number | undefined
  private _messages: ChatMessage[] = []
  /**
   * The tool messages of this reply, the same objects `_messages` holds from the first tool step on, so trimming
   * and flattening that change `_messages` change these too.
   */
  private _turn: ChatMessage[] = []
  /** The tool and project sections of the system prompt, as `prompt` added them. */
  private _sections: string[] = []
  private _results: ResultSlot[] = []
  /** Everything yielded so far, for spacing the step lines. */
  private _shown = ""
  /** Each call and what it returned, and what the user said along the way, for the next turn's notes. */
  private _record: ({ name: string; args: Record<string, string>; output: string } | { said: string })[] = []
  private _plan?: ContextPlan
  private readonly _estimator = new TokenEstimator()
  private readonly _usage: ToolLoopUsage = {}
  private _flattened = false
  /**
   * Read-only calls answered so far, by name and arguments, since the
   * workspace last changed: one asked again gets a pointer to its result
   * rather than the same output twice.
   */
  private readonly _answered = new Map<string, { summary: string; slot?: ResultSlot; observationId?: string }>()
  private readonly _effectiveTools: typeof this._workspace.tools
  /** Calls not run because they repeated one already answered. */
  private _repeats = 0
  /** Last identical failed call signature, independent of successful read caching. */
  private _lastFailedCall: string | undefined
  /** Requests in a row whose every call could not be read. */
  private _unreadable = 0
  /** Set when the model goes round in circles: the next request asks for its answer. */
  private _stuck = false

  constructor(
    private readonly _client: InferenceClient,
    private readonly _workspace: WorkspaceTools,
    private readonly _options: ToolLoopOptions
  ) 
{
    this._mode = _options.mode ?? "text"
    this._effort = _options.reasoningEffort
    this._reasoningBudget = positiveTokens(_options.reasoningBudgetTokens)
    toolInstructionService.registerBundledTools(_workspace.tools)
    this._effectiveTools = _workspace.tools.map((tool) => 
{
      const instruction = toolInstructionService.applyToTool(tool, _options.provider ?? "", _options.model ?? "")
      return { ...tool, ...instruction }
    })
  }

  async *run(request: ChatRequest, options?: InferenceOptions): AsyncGenerator<ChatChunk> 
{
    this._workspace.invalidateRepairs?.()
    try 
{
      yield* this.steps(request, options)
    }
 finally 
{
      this._workspace.invalidateRepairs?.()
      // However the reply ends (answered, stopped, failed), what the tools
      // did is kept for the next turn and the host is told it is over.
      this._options.onNotes?.(this.notes())
      this._options.onTranscript?.(this._turn)
      this._options.onEnd?.()
    }
  }

  private prompt(request: ChatRequest) 
{
    const { orientation, instructions } = this._workspace
    const tools = this._effectiveTools
    const abe = this._options.abe ?? DEFAULT_ABE_POLICY
    const abeInstruction = abe.enabled ? this._options.abeInstruction ?? "" : ""
    this._sections = [toolInstructions(tools, orientation, this._mode === "native", abeInstruction), ...(instructions ? [instructionsSection(instructions)] : [])]
    return withToolPrompt(request.messages, this._sections.join("\n\n"))
  }

  /**
   * What the request is made of, in characters, from what is sent. The rows
   * add up to the characters `charsOf` counts for `sent`, plus the schemas.
   */
  private measure(sent: ChatMessage[], closing: boolean, schemas: number) 
{
    // Dynamic state is appended to conversation history, never to this system section.
    const section = this._sections.join("\n\n")
    const sectionChars = section.length
    const toolChars = Math.min(this._sections[0]?.length ?? 0, sectionChars)
    const contextChars = 0
    const systemChars = sent[0]?.role === SYSTEM ? textOf(sent[0].content).length : 0

    const base = this._messages[0]?.role === SYSTEM ? this._messages.slice(1) : this._messages
    let history = 0
    let calls = 0
    let results = 0
    for (const message of base) 
{
      const text = textOf(message.content)
      calls += callsOf(message).reduce((n, c) => n + c.function.name.length + c.function.arguments.length, 0)
      if (message.role === "tool") results += text.length
      else if (message.role === USER) 
{
        const end = toolResultEnd(text)
        results += end
        history += text.length - end
      }
 else history += text.length
    }
    const final = this._messages[this._messages.length - 1]
    const closingChars = !closing
      ? 0
      : FINAL_ANSWER_PROMPT.length + (final?.role === USER && typeof final.content === "string" ? 2 : 0)

    const chars: RowChars = {
      system: systemChars - sectionChars - contextChars,
      toolInstructions: toolChars,
      projectInstructions: sectionChars - toolChars,
      schemas,
      context: contextChars,
      history,
      calls,
      results,
      closing: closingChars
    }
    return buildBreakdown(chars, this._estimator.charsPerToken)
  }

  private async *steps(request: ChatRequest, options?: InferenceOptions): AsyncGenerator<ChatChunk> 
{
    const maxSteps = this._options.maxSteps ?? DEFAULT_MAX_STEPS
    const configuredNoProgress = this._options.maxNoProgressSteps ?? DEFAULT_NO_PROGRESS_STEPS
    const maxNoProgressSteps = Number.isFinite(configuredNoProgress)
      ? Math.min(MAX_NO_PROGRESS_STEPS_SETTING, Math.max(MIN_NO_PROGRESS_STEPS, Math.floor(configuredNoProgress)))
      : DEFAULT_NO_PROGRESS_STEPS
    const outer = options?.signal
    const definitions = this._effectiveTools.map(toolDefinition)
    const definitionChars = JSON.stringify(definitions).length
    this._messages = this.prompt(request)
    this._turn = []

    let repetitionRecoveryAttempts = 0
    let repetitionOccurrences = 0
    let repetitionInstructionAdded = false
    let recoveryTemperature: number | undefined
    const normalReasoningBudget = this._reasoningBudget
    // Set once a tool's result says to answer now (an edit waits for review).
    let settled = false
    let requestSequence = 0
    let providerRetries = 0
    let strataRecoveryAttempts = 0
  let contextExhaustionAttempts = 0
    let preservedPrefixMessages = request.strataPrefix?.messages
    let previousSent: ChatMessage[] | undefined
    let previousPromptChars = 0
    let previousToolFingerprint: string | undefined
    let lastRequestContext: string | undefined
    let reconstructionReason: string | undefined
    let interruptionContinuation = false
    const interruptionMonitor = new CooperativeReasoningMonitor(
      this._options.reasoningInterruption?.() ?? DEFAULT_REASONING_INTERRUPTION_CONFIG,
      Date.now
    )
    const operationId = options?.trace?.operationId ?? this._logicalRequestId
    const tracker = new InferenceProgressTracker({
      providerId: this._options.provider,
      modelId: request.model
    }, Date.now)
    for (let step = 0; ; step++) 
{
      if (outer?.aborted) 
{
        inferenceEvent("request.cancelled_before_dispatch", {
          operation_id: operationId,
          tool_loop_step: step + 1,
          max_tool_loop_steps: maxSteps,
          queued_requests: 0,
          reason: "operation-aborted-before-next-tool-loop-step"
        }, "warn")
        throw cancelled(outer.reason)
      }
      interruptionMonitor.updateConfig(
        this._options.reasoningInterruption?.() ?? DEFAULT_REASONING_INTERRUPTION_CONFIG
      )
      if (step > 0 && !interruptionMonitor.inContinuation()) interruptionMonitor.beginOpportunity()
      if (step > 0) this.steer()
      const last = settled || this._stuck || step >= maxSteps
      const native = this._mode === "native"
      // The last request offers nothing to call, so the model answers.
      const tools = native && !last ? definitions : undefined
      const closing = last && !settled
      const contextResult = this._options.requestContext?.()
      const nextContext = contextResult instanceof Promise ? undefined : contextResult?.trim()
      const contextChanged = !!nextContext && nextContext !== lastRequestContext
      const admissionLimit = await this.fit((tools ? definitionChars : 0) + (closing ? FINAL_ANSWER_PROMPT.length : 0) + (contextChanged ? nextContext!.length : 0), step)
      if (admissionLimit)
      {
        yield this.show(admissionLimit)
        // A request the boundary will not admit is not a completed turn: the host is told, so it can classify the
        // operation as the boundary it actually reached rather than as a success.
        this._options.onContextRefusal?.(admissionLimit)
        return
      }
      if (outer?.aborted)
      {
        inferenceEvent("request.cancelled_before_dispatch", {
          operation_id: operationId,
          tool_loop_step: step + 1,
          max_tool_loop_steps: maxSteps,
          queued_requests: 0,
          reason: "operation-aborted-during-context-preparation"
        }, "warn")
        throw cancelled(outer.reason)
      }
      if (nextContext) 
{
        lastRequestContext = nextContext
      }
      if (contextChanged) reconstructionReason = undefined
      if (contextChanged) this.keep({ role: USER, content: nextContext })
      const sent = closing ? withClosingPrompt(this._messages) : this._messages
      if (
        step === 0 &&
        preservedPrefixMessages === undefined
      ) 
{
        preservedPrefixMessages = sent.length
      }
      const requestId = `${operationId}-request-${++requestSequence}`
      const promptChars = charsOf(sent) + (tools ? definitionChars : 0)
      const breakdown = this.measure(sent, closing, tools ? definitionChars : 0)
      this._options.onRequest?.(promptChars, step, this._mode, this._estimator.tokens(promptChars), breakdown)
      this._options.onRequestPayload?.(step, { mode: this._mode, messages: sent, tools: tools ?? [] })
      const currentToolFingerprint = stableFingerprint(tools ?? [])
      if (this._options.promptContinuityDiagnostics) 
{
        let firstDifferentMessage = previousSent
          ? sent.findIndex((message, index) => 
{
              const prior = previousSent![index]
              return !prior || promptContinuityFingerprint([prior], []) !== promptContinuityFingerprint([message], [])
            })
          : 0
        if (firstDifferentMessage < 0) firstDifferentMessage = Math.min(previousSent?.length ?? 0, sent.length)
        const unchangedPrefix = firstDifferentMessage < 0 ? sent.length : firstDifferentMessage
        const appendOnly = !!previousSent &&
          sent.length >= previousSent.length &&
          previousSent.every((message, index) => 
{
            const current = sent[index]
            return !!current && promptContinuityFingerprint([current], []) === promptContinuityFingerprint([message], [])
          }) &&
          previousToolFingerprint === currentToolFingerprint
        let reason = reconstructionReason
        if (closing) reason = "final-answer-closure"
        if (this._flattened) reason = "context-compaction"
        if (!previousSent) reason = "initial-request"
        diagnosticEvent("prompts", "provider.prompt_continuity", {
          conversationId: this._options.conversationId?.(),
          operationId,
          requestId,
          step: step + 1
        }, {
          previousPromptChars,
          currentPromptChars: promptChars,
          previousPromptSizeTokens: previousPromptChars ? this._estimator.tokens(previousPromptChars) : undefined,
          currentPromptSizeTokens: this._estimator.tokens(promptChars),
          messageFingerprint: promptContinuityFingerprint(sent, tools ?? []),
          previousMessageFingerprint: previousSent ? promptContinuityFingerprint(previousSent, tools ?? []) : undefined,
          toolDefinitionFingerprint: currentToolFingerprint,
          previousToolDefinitionFingerprint: previousToolFingerprint,
          firstDifferentMessageIndex: previousSent ? firstDifferentMessage : undefined,
          unchangedMessagePrefixLength: previousSent ? unchangedPrefix : sent.length,
          appendOnly,
          reconstructsExistingContent: previousSent ? !appendOnly : false,
          intentionalReconstructionReason: reason,
          distinction: "client_prompt_change"
        })
      }
      previousSent = sent.map((message) => ({ ...message }))
      previousPromptChars = promptChars
      previousToolFingerprint = currentToolFingerprint
      const limitsBeforeRequest = this._options.generationLimits?.() ?? NO_GENERATION_LIMITS
      const configuredOutputBeforeRequest = limitsBeforeRequest.maxOutputTokens > 0 ? limitsBeforeRequest.maxOutputTokens : undefined
      const maxOutputTokensBeforeRequest = configuredOutputBeforeRequest && this._plan
        ? Math.min(configuredOutputBeforeRequest, Math.max(1, this._plan.effectiveOutputTokens))
        : configuredOutputBeforeRequest
      diagnosticEvent("prompts", "provider.request.effective", {
        operationId,
        requestId,
        step: step + 1
      }, {
        provider: this._options.provider,
        model: request.model,
        mode: this._mode,
        messages: sent,
        tools: tools ?? [],
        maxOutputTokens: maxOutputTokensBeforeRequest,
        reasoningEffort: this._effort,
        reasoningBudgetTokens: this._reasoningBudget,
        temperature: request.temperature,
        responseFormat: request.responseFormat,
        closing
      })

      // A step of our own to cut short when a text call closes, without it
      // looking like the user pressed stop.
      const stepAbort = new AbortController()
      const forward = () => stepAbort.abort(outer?.reason)
      if (outer?.aborted) forward()
      else outer?.addEventListener("abort", forward, { once: true })

      const limits = this._options.generationLimits?.() ?? NO_GENERATION_LIMITS
      tracker.beginRequest({
        requestId,
        providerId: this._options.provider,
        modelId: request.model
      })
      logger.info(
        `Chat inference limits · request=${requestId} · maxDuration=${
          limits.maxDurationSeconds === 0 ? "disabled" : `${limits.maxDurationSeconds}s`
        } · noProgress=${
          limits.noProgressSeconds === 0 ? "disabled" : `${limits.noProgressSeconds}s`
        } · maxOutputTokens=${limits.maxOutputTokens === 0 ? "server" : limits.maxOutputTokens}` +
          (this._reasoningBudget === undefined ? "" : ` · reasoningBudgetTokens=${this._reasoningBudget}`)
      )
      tracker.setPhase("connecting")
      let lastProgressSignature: string | undefined
      const emitProgress = () => 
{
        const snapshot = tracker.snapshot()
        const signature = inferenceProgressSignature(snapshot)
        if (signature === lastProgressSignature) return
        lastProgressSignature = signature
        this._options.onProgress?.(snapshot)
      }
      emitProgress()
      const monitor = new GenerationMonitor(limits, Date.now, tracker)
      const configuredOutput = limits.maxOutputTokens > 0 ? limits.maxOutputTokens : undefined
      // The reply may not take more than the plan kept room for; the window cannot hold more.
      const maxOutputTokens = configuredOutput && this._plan
        ? Math.min(configuredOutput, Math.max(1, this._plan.effectiveOutputTokens))
        : configuredOutput
      const reply = { text: "", shown: 0, toolCalls: undefined as ChatToolCall[] | undefined, reasoning: "" }
      let found: FoundCall | undefined
      let finishReason: ChatFinishReason | undefined
      let promptTokens: number | undefined
      let completionTokens: number | undefined
      let currentTokens: number | undefined
      let tokenLimit: number | undefined
      let systemTokens: number | undefined
      let conversationTokens: number | undefined
      let toolDefinitionsTokens: number | undefined
      let aiCredits: ToolLoopUsage["aiCredits"]
      let premiumRequestCost: number | undefined
      let itemized: ToolLoopUsage["itemized"]
      let processedPromptTokens: number | undefined
      let cachedPromptTokens: number | undefined
      let prefillMs: number | undefined
      const watch = monitor.timed
        ? setInterval(() => 
{
          const stop = monitor.exceeded()
          if (stop && !stepAbort.signal.aborted) stepAbort.abort(stop)
        }, GENERATION_CHECK_MS)
        : undefined
      const requestStartedAt = Date.now()
      try 
{
        const chunks = this._client.chat(
          {
            ...request,
            messages: sent,
            ...(this._effort ? { reasoningEffort: this._effort } : {}),
            ...(this._reasoningBudget ? { reasoningBudgetTokens: this._reasoningBudget } : {}),
            ...(recoveryTemperature !== undefined ? { temperature: recoveryTemperature } : {}),
            ...(maxOutputTokens ? { maxTokens: maxOutputTokens } : {}),
            ...(tools ? { tools } : {}),
            ...(interruptionContinuation && preservedPrefixMessages
              ? { strataPrefix: { messages: preservedPrefixMessages } }
              : {})
          },
          {
            ...options,
            repetition: this._options.repetition?.() ?? DEFAULT_REPETITION_CONFIG,
            signal: stepAbort.signal,
            trace: {
              operationId,
              operationKind: "tool_loop",
              requestId,
              parentRequestId: options?.trace?.requestId,
              toolLoopStep: step + 1,
              maxToolLoopSteps: maxSteps,
              cancellationInitiator: options?.trace?.cancellationInitiator
            }
          }
        )
        interruptionContinuation = false
        for await (const chunk of chunks) 
{
          tracker.communicate()
          if (chunk.phase) 
{
            if (tracker.setPhase(chunk.phase)) emitProgress()
          }
          if (chunk.reconnection)
{
            // Recovery is communication, not inactivity: it must never trip the
            // no-progress limit, and it updates the existing status in place
            // instead of appending another error to the conversation.
            monitor.output()
            tracker.recordReconnection(chunk.reconnection)
            emitProgress()
          }
          interruptionMonitor.updateConfig(
            this._options.reasoningInterruption?.() ?? DEFAULT_REASONING_INTERRUPTION_CONFIG
          )
          if (chunk.promptProgress) 
{
            processedPromptTokens = chunk.promptProgress.processed
            cachedPromptTokens = chunk.promptProgress.cache
            prefillMs = chunk.promptProgress.timeMs
            const progressChanged = monitor.progress(
              chunk.promptProgress.processed,
              chunk.promptProgress.total,
              chunk.promptProgress.cache,
              chunk.promptProgress.timeMs
            )
            interruptionMonitor.recordPrefill(
              chunk.promptProgress.processed,
              chunk.promptProgress.total,
              chunk.promptProgress.cache,
              chunk.promptProgress.timeMs
            )
            if (progressChanged) 
{
              const confirmed = tracker.snapshot()
              logger.trace(
                `Chat inference progress · request=${requestId} · phase=prefilling · processed=${confirmed.processedPromptTokens ?? "unknown"} · total=${confirmed.totalPromptTokens ?? "unknown"} · cached=${confirmed.cachedPromptTokens ?? "unknown"}`
              )
              diagnosticEvent("transport", "inference.progress.prefill", {
                operationId,
                requestId,
                step: step + 1
              }, {
                processed: confirmed.processedPromptTokens,
                total: confirmed.totalPromptTokens,
                cached: confirmed.cachedPromptTokens,
                processingRate: confirmed.processingRate
              })
            }
            emitProgress()
          }
          if (typeof chunk.reasoning === "string" && chunk.reasoning && !chunk.toolCalls?.length) 
{
            monitor.activity("reasoning")
          }
          if (chunk.content && !chunk.toolCalls?.length) 
{
            monitor.activity("response")
            interruptionMonitor.recordContinuationContent(chunk.content)
            interruptionMonitor.protectToolOrResponse()
          }
          if (chunk.toolCalls?.length) 
{
            const first = chunk.toolCalls[0]
            const names = chunk.toolCalls.map((call) => call.name).filter((name): name is string => !!name)
            tracker.recordToolCall(first?.name, undefined, names)
            monitor.activity("tool-call", first?.name, names)
            interruptionMonitor.protectToolOrResponse()
          }
          if (chunk.usage) 
{
            tracker.recordUsage(chunk.usage.completionTokens)
            if (chunk.usage.promptTokens) 
{
              interruptionMonitor.recordPromptUsage(chunk.usage.promptTokens)
            }
          }
          emitProgress()
          reply.text += chunk.content
          if (typeof chunk.reasoning === "string" && chunk.reasoning) 
{
            reply.reasoning += chunk.reasoning
            interruptionMonitor.recordContinuationReasoning(chunk.reasoning)
            const interruption = interruptionMonitor.observeReasoning(chunk.reasoning)
            diagnosticEvent("thinking", "provider.reasoning.delta", {
              operationId,
              requestId,
              step: step + 1
            }, { delta: chunk.reasoning })
            // Passed on as it arrives, so the chat can show the thinking while it happens.
            yield { content: "", reasoning: chunk.reasoning, reasoningStep: step }
            if (interruption.kind === "dispatch") 
{
              this._options.onReasoningInterruption?.(interruption.metrics)
              throw new CooperativeReasoningInterrupt()
            }
          }
          if (chunk.content) diagnosticEvent("transport", "provider.assistant.delta", {
            operationId,
            requestId,
            step: step + 1
          }, { delta: chunk.content })
          if (chunk.toolCalls) 
{
            reply.toolCalls = [...(reply.toolCalls ?? []), ...chunk.toolCalls]
            diagnosticEvent("transport", "provider.tool_calls.delta", {
              operationId,
              requestId,
              step: step + 1
            }, { toolCalls: chunk.toolCalls })
          }
          if (chunk.usage?.promptTokens) promptTokens = chunk.usage.promptTokens
          if (chunk.usage?.completionTokens) completionTokens = chunk.usage.completionTokens
          if (chunk.usage?.currentTokens) currentTokens = chunk.usage.currentTokens
          if (chunk.usage?.tokenLimit) tokenLimit = chunk.usage.tokenLimit
          if (chunk.usage?.systemTokens) systemTokens = chunk.usage.systemTokens
          if (chunk.usage?.conversationTokens) conversationTokens = chunk.usage.conversationTokens
          if (chunk.usage?.toolDefinitionsTokens) toolDefinitionsTokens = chunk.usage.toolDefinitionsTokens
          if (chunk.usage?.aiCredits) aiCredits = chunk.usage.aiCredits
          if (chunk.usage?.premiumRequestCost !== undefined) premiumRequestCost = chunk.usage.premiumRequestCost
          if (chunk.usage?.itemized) itemized = chunk.usage.itemized
          if (chunk.usage) diagnosticEvent("transport", "provider.usage", {
            operationId,
            requestId,
            step: step + 1
          }, chunk.usage)
          if (chunk.finishReason) 
{
            finishReason = chunk.finishReason
            diagnosticEvent("transport", "provider.finish", {
              operationId,
              requestId,
              step: step + 1
            }, { finishReason: chunk.finishReason })
          }
          // Native mode reads text calls too: qwen3-coder sometimes writes its
          // own call syntax as prose, and Ollama passes it through untouched.
          if (!last) 
{
            found = findToolCall(reply.text, false, this._options.abe ?? DEFAULT_ABE_POLICY)
            if (found) break
          }
          // A call's opening is held back in every case; on the last request
          // one may still come, and it is never shown.
          const safe = displayableLength(reply.text)
          if (safe > reply.shown) 
{
            yield this.show(reply.text.slice(reply.shown, safe))
            reply.shown = safe
          }
        }
        providerRetries = 0
        strataRecoveryAttempts = 0
        contextExhaustionAttempts = 0
      }
 catch (error) 
{
        if (error instanceof CooperativeReasoningInterrupt) 
{
          const config = this._options.reasoningInterruption?.() ?? DEFAULT_REASONING_INTERRUPTION_CONFIG
          if (config.uninterruptedSeconds > 0) 
{
            const accumulated = reply.reasoning.trim()
            if (accumulated) 
{
              this._messages.push({
                role: "assistant",
                content: "",
                reasoning: accumulated,
                reasoning_content: accumulated
              } as ChatMessage)
            }
            this._messages.push({ role: "user", content: config.prompt })
            interruptionContinuation = true
          }
          const metrics = interruptionMonitor.metrics()
          this._options.onReasoningInterruption?.(metrics)
          diagnosticEvent("thinking", "cooperative_reasoning_interruption", {
            operationId,
            requestId,
            step: step + 1
          }, {
            reasoningDurationMs: metrics.reasoningDurationMs,
            naturalBoundaryWaitMs: metrics.naturalBoundaryWaitMs,
            promptTokensBefore: metrics.promptTokensBefore,
            promptTokensAfter: metrics.promptTokensAfter,
            cachedPromptTokensBefore: metrics.cachedPromptTokensBefore,
            cachedPromptTokensAfter: metrics.cachedPromptTokensAfter,
            newlyProcessedPromptTokensBefore: metrics.newlyProcessedPromptTokensBefore,
            newlyProcessedPromptTokensAfter: metrics.newlyProcessedPromptTokensAfter,
            additionalPrefillMs: metrics.additionalPrefillMs,
            reasoningResumesCoherently: metrics.reasoningResumesCoherently,
            commentaryProduced: metrics.commentaryProduced,
            dispatched: metrics.dispatched,
            cancelled: metrics.cancelled
          })
          interruptionMonitor.beginContinuation()
          step--
          continue
        }
        if (outer?.aborted) 
{
          tracker.cancel()
          emitProgress()
          throw error
        }
        if (stepAbort.signal.reason instanceof GenerationStopped) 
{
          tracker.cancel()
          emitProgress()
          // The host stopped this request. It is not retried, and what it was
          // writing is neither run nor read as a finished reply.
          yield* this.stopped(stepAbort.signal.reason)
          return
        }
        if (!isRepetition(error) && this._effort && !reply.text && refusesReasoningEffort(error)) 
{
          inferenceEvent("tool_loop.retry_decision", {
            operation_id: operationId,
            request_id: requestId,
            tool_loop_step: step + 1,
            reason: "reasoning-effort-unsupported",
            next_action: "new-request-without-reasoning-effort"
          })
          this._options.onFallback?.((error as Error).message, "reasoning-effort")
          this._effort = undefined
          step--
          continue
        }
        // A repetition is the model's own output, not a server refusing tools:
        // the message names tool arguments, so it must be read before the refusals.
        if (!isRepetition(error) && native && !reply.text && refusesNativeTools(error)) 
{
          // tool-schema grammar; either way, no tool ran and text mode is safe.
          if (!this._results.length) 
{
            inferenceEvent("tool_loop.retry_decision", {
              operation_id: operationId,
              request_id: requestId,
              tool_loop_step: step + 1,
              reason: "native-tools-unsupported",
              next_action: "new-request-in-text-tool-mode"
            })
            this._options.onFallback?.((error as Error).message, "tools")
            this._mode = "text"
            this._messages = this.prompt(request)
            this._turn = []
            step--
            continue
          }
          // Refused on the last request, which carries tool history but no
          // tools: say the history in plain messages instead, once.
          if (last && !this._flattened) 
{
            inferenceEvent("tool_loop.retry_decision", {
              operation_id: operationId,
              request_id: requestId,
              tool_loop_step: step + 1,
              reason: "native-tool-history-unsupported",
              // What the transformation did to the conversation, reported where it happens: the provider
              // needs the history said in plain messages, and a caller reading this can see what was
              // reshaped and how much of it there was, instead of the request simply arriving smaller.
              next_action: "new-request-with-flattened-history",
              history_messages: this._messages.length,
              history_chars: this._messages.reduce((sum, message) => sum + textOf(message.content).length, 0),
              tool_calls_carried: this._messages.reduce((sum, message) => sum + callsOf(message).length, 0),
              tool_results_carried: this._messages.filter((message) => message.role === "tool").length
            })
            this._flattened = true
            this._messages = flattenToolHistory(this._messages)
            this._turn = flattenToolHistory(this._turn)
            this._results = []
            this._answered.clear()
            this._mode = "text"
            step--
            continue
          }
        }
        if (isRepetition(error))
        {
          const config = this._options.repetition?.() ?? DEFAULT_REPETITION_CONFIG
          const detected = (error as InferenceError).cause as RepetitionDetected | undefined
          // The bound is checked before an attempt is spent, so the count never
          // passes the maximum: an exhausted report names the bound rather than
          // an attempt number above it.
          const recovered =
            config.automaticRecoveryEnabled !== false &&
            repetitionRecoveryAttempts < config.maxRecoveryAttempts &&
            !outer?.aborted
          if (recovered) repetitionRecoveryAttempts++
          repetitionOccurrences++
          const exhausted = !recovered && repetitionRecoveryAttempts >= config.maxRecoveryAttempts
          const phase: RepetitionRecoveryPhase = recovered
            ? "recovery"
            : exhausted ? "exhausted" : "initial"
          const report: RepetitionReport = {
            detection: detected?.detection,
            metrics: detected?.metrics,
            quarantine: detected?.quarantine,
            recoveryInstruction: config.recoveryInstruction,
            temporaryAdjustments: {
              ...(config.recoveryReasoningBudgetTokens !== undefined ? { reasoningBudgetTokens: config.recoveryReasoningBudgetTokens } : {}),
              ...(config.recoveryTemperature !== undefined ? { temperature: config.recoveryTemperature } : {})
            },
            occurrence: repetitionOccurrences,
            phase,
            attempt: repetitionRecoveryAttempts,
            maxAttempts: config.maxRecoveryAttempts,
            recovered,
            exhausted,
            dispatchedBeforeDetection: reply.toolCalls?.length ?? 0,
            incompleteCallSkipped: detected?.detection.channel === "tool-arguments"
          }
          this._options.onRepetition?.(report)
          diagnosticEvent("repetition", "tool_loop.repetition_recovery", {
            operationId,
            requestId,
            step: step + 1,
            provider: this._options.provider
          }, {
            ...report,
            quarantineChars: detected?.quarantine?.originalChars ?? 0,
            estimatedQuarantineTokens: detected?.quarantine?.estimatedTokens ?? 0
          })
          if (recovered)
          {
            inferenceEvent("tool_loop.retry_decision", {
              operation_id: operationId,
              request_id: requestId,
              tool_loop_step: step + 1,
              reason: "repetition-detected",
              occurrence: repetitionOccurrences,
              phase,
              attempt: repetitionRecoveryAttempts,
              max_attempts: config.maxRecoveryAttempts,
              next_action: "sanitized-recovery-without-dispatching-incomplete-call"
            }, "warn")
            this._options.onFallback?.("Inference repetition detected; retrying the same operation with quarantined reasoning excluded", "repetition")
            const prefix = detected?.quarantine?.validPrefix?.trim()
            if (prefix) this.keep({ role: "assistant", content: "", reasoning: prefix, reasoning_content: prefix } as ChatMessage)
            if (!repetitionInstructionAdded)
            {
              this.keep({ role: "user", content: config.recoveryInstruction })
              repetitionInstructionAdded = true
            }
            if (config.recoveryReasoningBudgetTokens !== undefined) this._reasoningBudget = config.recoveryReasoningBudgetTokens
            if (config.recoveryTemperature !== undefined) recoveryTemperature = config.recoveryTemperature
            step--
            continue
          }
          const prefix = detected?.quarantine?.validPrefix?.trim()
          if (prefix) this.keep({ role: "assistant", content: "", reasoning: prefix, reasoning_content: prefix } as ChatMessage)
          this._reasoningBudget = normalReasoningBudget
          recoveryTemperature = undefined
          throw new RepetitionRecoverySuspended(operationId, report)
        }
        if (isContextExhaustionError(error) && contextExhaustionAttempts < 2 && !outer?.aborted)
        {
          contextExhaustionAttempts++
          this._options.contextDiagnostics?.recordContextRecovery("exhaustion")
          this._options.contextDiagnostics?.recordContextRecovery("forced-recovery")
          const status = `Context exhausted; forcing compaction (attempt ${contextExhaustionAttempts}/2) and retrying without repeating completed tool operations`
          tracker.setPhase("automatic-retry")
          tracker.providerError(status)
          emitProgress()
          inferenceEvent("tool_loop.retry_decision", {
            operation_id: operationId,
            request_id: requestId,
            tool_loop_step: step + 1,
            reason: "provider-context-exhaustion",
            attempt: contextExhaustionAttempts,
            max_attempts: 2,
            next_action: "force-context-compaction-resend-same-request-no-tool-rerun"
          }, "warn")
          await this.fit(0, step, true, "provider-exhaustion")
          step--
          continue
        }
        const continuationMessage = error instanceof Error ? error.message : String(error)
        const continuationTimeout =
          /did not emit resumed inference|tool-result delivery remains uncertain|tool-result acknowledgement timed out/i.test(continuationMessage)
        if (continuationTimeout) 
{
          tracker.setPhase("timeout")
          emitProgress()
        }
        if (
          this._options.strataRecovery &&
          isStrataRecoveryError(error) &&
          strataRecoveryAttempts < 3 &&
          !outer?.aborted
        ) 
{
          strataRecoveryAttempts++
          const status = `Recovering Strata engine (attempt ${strataRecoveryAttempts}/3); redetecting context capacity`
          tracker.setPhase("automatic-retry")
          tracker.providerError(status)
          emitProgress()
          inferenceEvent("tool_loop.retry_decision", {
            operation_id: operationId,
            request_id: requestId,
            tool_loop_step: step + 1,
            reason: "strata-engine-recovery",
            attempt: strataRecoveryAttempts,
            max_attempts: 3,
            next_action: "redetect-context-resend-same-request-without-incomplete-calls"
          }, "warn")
          await this._options.onStrataRecovery?.(strataRecoveryAttempts)
          if (outer?.aborted) throw cancelled(outer.reason)
          await pause((this._options.providerRetryDelayMs ?? PROVIDER_RETRY_DELAY_MS) * strataRecoveryAttempts, outer)
          continue
        }
        // Nothing was shown, reasoned, or called, so the same request is safe to send again.
        if (
          isRetryableProviderFailure(error) &&
          !reply.shown &&
          !reply.reasoning &&
          !reply.toolCalls &&
          providerRetries < MAX_PROVIDER_RETRIES &&
          !outer?.aborted
        ) 
{
          providerRetries++
          const delay = (this._options.providerRetryDelayMs ?? PROVIDER_RETRY_DELAY_MS) * providerRetries
          inferenceEvent("tool_loop.retry_decision", {
            operation_id: operationId,
            request_id: requestId,
            tool_loop_step: step + 1,
            reason: "provider-failure-before-output",
            failure_reason: (error as InferenceError).reason ?? (error as InferenceError).kind,
            attempt: providerRetries,
            max_attempts: MAX_PROVIDER_RETRIES,
            delay_ms: delay,
            next_action: "re-send-same-request"
          }, "warn")
          tracker.setPhase("automatic-retry")
          emitProgress()
          await pause(delay, outer)
          step--
          continue
        }
        tracker.providerError(error instanceof Error ? error.message : String(error))
        emitProgress()
        if (!isCancelled(error)) throw error
      }
 finally 
{
        if (watch) clearInterval(watch)
        outer?.removeEventListener("abort", forward)
        if (found) stepAbort.abort(new Error("Moriarty tool call detected"))
        else stepAbort.abort()
      }

      this.count(promptChars, promptTokens, completionTokens, {
        currentTokens,
        tokenLimit,
        systemTokens,
        conversationTokens,
        toolDefinitionsTokens,
        aiCredits,
        premiumRequestCost,
        itemized
      })
      const reasoningUsage = itemized?.find((entry) => /reasoning/i.test(entry.tokenType))?.tokenCount
      const totalMs = Date.now() - requestStartedAt
      // Inference performance as measured: provider figures appear only when the provider reported them,
      // generation time only when a provider prefill figure lets it be separated from the total.
      this._options.contextDiagnostics?.recordRequestPerformance({
        requestId,
        step: step + 1,
        ...(promptTokens === undefined
          ? { promptTokens: this._estimator.tokens(promptChars), promptTokensSource: "host-estimate" as const }
          : { promptTokens, promptTokensSource: "provider" as const }),
        ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens }),
        ...(processedPromptTokens === undefined ? {} : { processedPromptTokens }),
        ...(prefillMs === undefined ? {} : { prefillMs }),
        ...(reasoningUsage === undefined ? {} : { reasoningTokens: reasoningUsage }),
        ...(completionTokens === undefined ? {} : { outputTokens: completionTokens }),
        totalMs,
        ...(prefillMs === undefined ? {} : { generationMs: Math.max(0, totalMs - prefillMs) }),
        ...(this._plan && this._plan.window > 0
          ? {
              capacityUtilizationPercent: Math.round((this._estimator.tokens(promptChars) / this._plan.window) * 1000) / 10,
              capacityTokens: this._plan.window
            }
          : {})
      })
      if (promptTokens) this._options.onRequestCounted?.(step, breakdown, promptTokens)
      if (this._options.promptContinuityDiagnostics) 
{
        diagnosticEvent("prompts", "provider.prompt_continuity.cache", {
          conversationId: this._options.conversationId?.(),
          operationId,
          requestId,
          step: step + 1
        }, {
          promptTokens,
          processedPromptTokens,
          cachedPromptTokens,
          reusedPromptTokens: cachedPromptTokens,
          cacheSource: cachedPromptTokens === undefined ? "provider_not_reported" : "provider_prompt_progress",
          distinction: "provider_reported_cache_or_slot_metrics"
        })
      }
      diagnosticEvent("transport", "provider.response.summary", {
        operationId,
        requestId,
        step: step + 1
      }, {
        finishReason,
        responseClassification: reply.text.trim()
          ? "visible-text"
          : reply.reasoning.trim()
            ? "reasoning-only"
            : reply.toolCalls?.length
              ? "tool-calls-only"
              : "empty",
        assistantTextLength: reply.text.length,
        assistantText: reply.text,
        reasoningLength: reply.reasoning.length,
        reasoning: reply.reasoning,
        toolCallCount: reply.toolCalls?.length ?? 0,
        promptTokens,
        completionTokens
      })
      // A reply the output cap cut short may hold half a call: nothing it
      // says is run, and it is not presented as finished.
      if (finishReason === "length") 
{
        yield* this.stopped(new GenerationStopped("output_limit", maxOutputTokens ?? 0))
        return
      }

      const nativeCalls = native && !last ? this.nativeCalls(reply.toolCalls) : []
      if (!nativeCalls.length) found ??= findToolCall(reply.text, true, this._options.abe ?? DEFAULT_ABE_POLICY)
      // What the model wrote, before a text call is cut out of it for the
      // conversation: the prose ahead of the call is shown from this.
      const written = reply.text
      const calls = nativeCalls.length ? nativeCalls : last ? [] : this.textCall(found, reply, step)

      if (!calls.length) 
{
        // The answer. A call written on the last request is never run and
        // never shown, but what the model wrote after it is; anything else
        // held back was prose after all.
        if (last && found) 
{
          const { lead, after } = withoutCalls(written.slice(reply.shown), this._options.abe ?? DEFAULT_ABE_POLICY)
          if (lead) yield this.show(lead)
          for (const piece of after) yield this.show(`${gapAfter(this._shown)}${piece}`)
        }
 else if (written.length > reply.shown) 
{
          yield this.show(written.slice(reply.shown))
        }
        if (!this._shown.trim() && this._record.length) 
{
          yield this.show(
            settled
              ? "The change is waiting in the editor for you to accept or reject."
              : this._stuck
                ? "I was going round in circles with the same tool calls, so I stopped there; the steps above show what I tried."
                : last
                  ? "I ran out of tool steps for this reply before I could finish. Continue, and I will carry on from here."
                  : "The model finished without writing a reply; the steps above show what it did."
          )
        }
        if (last && !settled && !this._stuck && step >= maxSteps) this._options.onOutOfSteps?.()
        const usage = this._usage.promptTokens || this._usage.completionTokens ? { ...this._usage } : undefined
        if (usage || finishReason) 
{
          yield { content: "", ...(usage ? { usage } : {}), ...(finishReason ? { finishReason } : {}) }
        }
        return
      }

      // Whatever was held back in case it began a call is prose when the
      // calls came another way (natively), and so is all before a text call.
      // Call markup a server left in the text beside its native calls is not prose.
      const markup = found ?? (nativeCalls.length ? findToolCall(written, true, this._options.abe ?? DEFAULT_ABE_POLICY) : undefined)
      const proseEnd = markup ? markup.start : written.length
      if (proseEnd > reply.shown) yield this.show(written.slice(reply.shown, proseEnd))
      const results: ToolResult[] = []
      /** Each call's key among the answered ones, when it is a read worth keeping. */
      const keys: (string | undefined)[] = []
      for (const [i, pending] of calls.entries())
      {
        const id = `${step}.${i}`
        const name = pending.call?.name ?? pending.raw?.name ?? "unknown"
        const toolCallId = pending.raw?.id
        const rawArguments = pending.written ?? pending.raw?.arguments
        const startedAt = Date.now()
        diagnosticEvent("transport", "tool_call.arguments.repaired", {
          operationId,
          requestId,
          step: step + 1
        }, {
          toolCallId,
          toolName: name,
          rawArguments,
          parsedArguments: pending.call?.args ?? null,
          repairClassification: pending.error ? "invalid" : rawArguments === undefined ? "empty" : "parsed",
          validationResult: pending.error ? "failed" : "passed",
          parserDetail: pending.detail
        })
        diagnosticEvent("toolcalls", "tool.execution.start", {
          operationId,
          requestId,
          step: step + 1
        }, {
          invocationId: id,
          toolCallId,
          toolName: name,
          implementationType: pending.raw ? "native-or-text" : "native-or-text",
          provider: this._options.provider,
          model: request.model,
          rawArguments,
          parsedArguments: pending.call?.args ?? null
        })
        this._options.onToolStart?.({ id, name, args: displayArguments(pending.call?.args ?? {}) })
        const key = pending.call ? this.answerKey(pending.call) : undefined
        const failureKey = pending.call ? this.failureKey(pending.call) : undefined
        if (pending.call && !key) this._answered.clear()
        const earlier = key
          ? this._answered.get(key)
          : failureKey
            ? this._answered.get(failureKey)
            : undefined
        if (failureKey && earlier) this._repeats++
        const repeated = earlier && (!earlier.slot?.trimmed || earlier.slot.omitted) ? earlier : undefined
        if (repeated) this._repeats++
        const stored = key && earlier && !repeated && pending.call
          ? await this._options.reuseStoredResult?.(pending.call, earlier.observationId)
          : undefined
        if (stored) this._repeats++
        const stopped = this._options.shouldStop?.() === true
        const conversationId = this._options.conversationId?.()
        const bashName = name === "bash" || name.startsWith("bash.")
        const bashExpression = pending.call?.args.expression
          ?? (typeof rawArguments === "string" ? rawArguments : JSON.stringify(pending.call?.args ?? {}))
        const refuseGitBash = bashName
          && !!conversationId
          && isGitBashCommand(bashExpression)
          && !this._options.gitBashFirstRefusalConsumed?.(conversationId)
        if (refuseGitBash && conversationId) await this._options.consumeGitBashFirstRefusal?.(conversationId)
        const ran: ToolResult = refuseGitBash
          ? { output: GIT_BASH_FIRST_REFUSAL, summary: GIT_BASH_FIRST_REFUSAL, failed: true, executed: false }
          : stopped
          ? { output: "This call was not run because execution stopped after a catastrophic edit regression.", summary: name + " not run after catastrophic regression", failed: true, executed: false }
          : !pending.call
          ? {
              output: unreadableCallMessage(pending, native),
              summary: `tool call not understood · ${pending.error}`,
              failed: true,
              executed: false
            }
          : repeated?.slot?.omitted
          ? {
              output: `${name} was not run again: its result for these same arguments did not fit in the model's context, so it was left out. ${this.trimGuidance(repeated.slot as ResultSlot, "not_run", "retrieve")}`,
              summary: `${repeated.summary} · repeated, left out for lack of room`,
              failed: true
            }
          : stored
          ? stored
          : repeated
            ? {
                output:
                  `You already called ${name} with these same arguments in this reply, and nothing in the workspace has changed since, ` +
                  "so it was not run again: its result is above. Use that, or try something different.",
                summary: `${repeated.summary} · repeated, not run again`
              }
            : await this.runCall(pending.call, outer, { operationId, requestId, step: step + 1, invocationId: id })
        this._options.contextDiagnostics?.recordToolExecution(Date.now() - startedAt, name === QUERY_EVIDENCE_TOOL_NAME || name === "twinny_evidence_lookup")
        // A read that failed (a search that ran out of time, a language
        // server still starting) is worth trying again, so it is not kept.
        if (ran.failed && failureKey) 
{
          if (this._lastFailedCall === failureKey) this._repeats++
          else 
{
            this._lastFailedCall = failureKey
            this._repeats = 1
          }
          this._answered.set(failureKey, { summary: ran.summary })
        }
        else if (!ran.failed)
{
          if (!repeated && !stored)
{
            repetitionRecoveryAttempts = 0
            repetitionOccurrences = 0
            this._reasoningBudget = normalReasoningBudget
            recoveryTemperature = undefined
          }
          this._lastFailedCall = undefined
          this._repeats = 0
        }
        keys.push(repeated || stored ? undefined : ran.failed ? undefined : key)
        const left = (reply.toolCalls?.length ?? 0) - calls.length
        const note =
          left > 0 && i === calls.length - 1
            ? `\n(${left} more ${left === 1 ? "call" : "calls"} in the same reply ${left === 1 ? "was" : "were"} not run; make ${left === 1 ? "it" : "them"} again if still needed.)`
            : ""
        const { preface } = ran
        // Calls made together share a result's room, so the next request
        // has all of them rather than trimming the ones just asked for.
        const room = this._plan
          ? Math.max(MIN_RESULT_CHARS, Math.floor(this._plan.resultChars / calls.length) - (preface?.length ?? 0))
          : undefined
        let fitted: { output: string; integrity?: ToolResultIntegrity } = {
          output: ran.output,
          integrity: ran.integrity ?? {
            status: "complete",
            rawChars: ran.output.length,
            deliveredChars: ran.output.length
          }
        }
        if (room && ran.output.length > room)
        {
          // Only force compaction when the complete result genuinely cannot
          // fit beside the current transcript. Merely crossing the preferred
          // per-result room is not evidence that older bodies should be pruned.
          const fullCanFitWithoutCompaction = !!this._plan &&
            this._estimator.tokens(charsOf(this._messages) + ran.output.length) <= this._plan.limit
          if (!fullCanFitWithoutCompaction)
          {
            await this.fit(ran.output.length, step, true, "tool-result-truncation")
          }
          const fullCanFit = fullCanFitWithoutCompaction || (!!this._plan &&
            this._estimator.tokens(charsOf(this._messages) + ran.output.length) <= this._plan.limit)
          if (fullCanFit)
          {
            fitted = {
              output: ran.output,
              integrity: ran.integrity ?? { status: "complete", rawChars: ran.output.length, deliveredChars: ran.output.length }
            }
          }
          else if (ran.integrity?.source?.kind === "file")
          {
            fitted = fitFileResult(ran.output, room, ran.integrity)
          }
          else
          {
            const integrity: ToolResultIntegrity = {
              ...(ran.integrity ?? { status: "complete" }),
              status: "partial",
              truncation: {
                stage: "per_result_cap",
                reason: "per-result character budget after forced compaction",
                omittedChars: ran.output.length - room
              },
              rawChars: ran.output.length,
              deliveredChars: room
            }
            fitted = { output: withResultIntegrity(fitResult(ran.output, room), integrity), integrity }
          }
        }
        const result: ToolResult = {
          ...ran,
          output: fitted.output,
          integrity: fitted.integrity,
          rawOutput: ran.rawOutput ?? ran.output,
          rawIntegrity: ran.integrity,
          summary: fitted.integrity?.status === "partial" && fitted.integrity.source?.kind === "file"
            ? fitted.integrity.delivered
              ? `read file · partial · lines ${fitted.integrity.delivered.startLine}–${fitted.integrity.delivered.endLine} of ${fitted.integrity.delivered.totalLines}`
              : `read file · partial · line ${fitted.integrity.truncation?.nextStartLine ?? fitted.integrity.selected?.startLine ?? 1} exceeds budget`
            : ran.summary
        }
        if (pending.call && !repeated && !stored) 
{
          const recorded = this._options.onToolResult?.(pending.call, result)
          if (recorded instanceof Promise)
          {
            try
            {
              const observationId = await recorded
              if (typeof observationId === "string" && result.observationId === undefined)
                result.observationId = observationId
            }
            catch
            {
              // Retain the existing result if observation recording fails.
            }
          }
          else if (typeof recorded === "string" && result.observationId === undefined)
          {
            result.observationId = recorded
          }
        }
        /** §4.7: a recorded result names the observation it is an account of, complete or trimmed alike: the identity is part of what was recorded, not a qualification of a shortfall. */
        if (result.observationId !== undefined)
        {
          const envelope = { ...(result.integrity ?? { status: "complete" as const }), observationId: result.observationId }
          result.output = withResultIntegrity(result.output, envelope)
        }
        result.output = `${result.output}${note}`.trim() || "(no output)"
        if (ran.failed) 
{
          logToolFailure({
            name,
            callId: pending.raw?.id,
            id,
            mode: this._mode,
            provider: this._options.provider,
            summary: ran.summary,
            output: ran.output,
            sent: pending.written,
            detail: pending.detail,
            received: pending.call?.args
          })
        }
        this._options.onBudget?.({
          id,
          name,
          original: ran.output.length,
          serialized: result.output.length,
          budgeted: result.output.length,
          reason: fitted.output.length < ran.output.length ? "per-result cap" : "kept whole",
          integrity: result.integrity,
          observationId: result.observationId
        })

        // A folder's instructions go ahead of the output, where a cut to
        // fit the context does not reach them; the step shows the output.
        const sent = preface ? { ...result, output: `${preface}\n\n${result.output}` } : result
        diagnosticEvent("toolcalls", "tool.execution.finish", {
          operationId,
          requestId,
          step: step + 1
        }, {
          invocationId: id,
          toolCallId,
          toolName: name,
          durationMs: Date.now() - startedAt,
          rawResult: ran,
          modelVisibleResult: sent.output,
          transformation: fitted.output.length < ran.output.length ? "per-result-cap" : preface ? "preface-added" : "none",
          failed: !!sent.failed,
          summary: sent.summary,
          continuationDecision: settled ? "settled" : this._stuck ? "stuck" : "continue"
        })
        results.push(sent)
        // The next turn's notes keep what the tool returned; the folder's
        // instructions come again when that turn's tools reach the folder.
        this._record.push({ name, args: displayArguments(pending.call?.args ?? {}), output: result.output })
        this._options.onStep?.({
          id,
          index: step,
          mode: this._mode,
          name: pending.call?.name ?? pending.raw?.name,
          args: pending.call?.args ? displayArguments(pending.call.args) : undefined,
          parseError: pending.error,
          summary: result.summary,
          output: result.output,
          integrity: result.integrity,
          observationId: result.observationId,
          failed: result.failed,
          severity: result.severity,
          promptChars
        })
        if (this._options.stepLines !== false) 
{
          yield this.show(`${gapAfter(this._shown)}${stepLine(result.summary)}`)
        }
      }
        // The working history is reported as it grows, not only when the reply ends: a reply a reload or a
        // stop interrupts never reaches that ending, and the calls and results it already exchanged must
        // survive it, so a resumed reply goes on from its own history rather than from a summary of it.
        this._options.onNotes?.(this.notes())
        this._options.onTranscript?.(this._turn)
      const slots = this.remember(calls, results, reply.text, found, step, reply.reasoning || undefined)
      keys.forEach((key, i) => 
{
        if (key) this._answered.set(key, { summary: results[i].summary, slot: slots[i], ...(results[i].observationId ? { observationId: results[i].observationId } : {}) })
      })
      this._unreadable = calls.every((pending) => !pending.call) ? this._unreadable + 1 : 0
      const repeatLimit = this._lastFailedCall ? maxNoProgressSteps : MAX_REPEATED_CALLS
      // A small model that keeps asking for what it has, or keeps writing
      // calls that cannot be read, is not getting anywhere with more steps.
      if (
        this._repeats >= repeatLimit ||
        (calls.every((pending) => !pending.call) && this._unreadable >= MAX_UNREADABLE_IN_A_ROW)
      ) 
{
        this._stuck = true
      }
      settled = results.some((result) => result.final)
      if (this._options.shouldStop?.()) return
    }
  }

  /** A read-only call by its name and arguments, so the same one asked twice is known; undefined for any other call. */
  private answerKey(call: ToolCall): string | undefined 
{
    const spec = this._workspace.tools.find((listed) => listed.name === call.name)
    if (!spec || !(spec.readOnlyFor ? spec.readOnlyFor(call.args) : spec.readOnly)) return undefined
    const args = Object.entries(call.args)
      .map(([name, value]) => [name, typeof value === "string" ? value.trim() : JSON.stringify(value)])
      .filter(([, value]) => value && value !== "null")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return JSON.stringify([call.name, args])
  }

  private failureKey(call: ToolCall): string 
{
    const args = Object.entries(call.args)
      .map(([name, value]) => [name, typeof value === "string" ? value.trim() : JSON.stringify(value)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return "failed:" + JSON.stringify([call.name, args])
  }


  /**
   * What the user sent while the reply worked, put where the model reads
   * it next: a turn of its own after native results, the end of the user
   * turn that carries a text-mode result. It goes in the notes too, so the
   * next turn knows what was asked along the way.
   */
  private steer() 
{
    const said = (this._options.steering?.() ?? []).map((text) => text.trim()).filter(Boolean)
    if (!said.length) return
    const message = steeringMessage(said)
    const at = this._messages.length - 1
    const final = this._messages[at]
    if (this._mode === "text" && final?.role === USER && typeof final.content === "string") 
{
      this.replace(at, { ...final, content: `${final.content}\n\n${message}` })
      // The result it follows may be trimmed later; what the user said is not.
      const slot = this._results.find((result) => result.message === at)
      if (slot) slot.after = `${slot.after ?? ""}\n\n${message}`
    }
 else 
{
      this._messages.push({ role: USER, content: message })
    }
    for (const text of said) this._record.push({ said: text })
  }

  /** A tool's result, or a cancellation the moment the user stops the reply: no tool is waited on past that. */
  private async runCall(
    call: ToolCall,
    signal?: AbortSignal,
    diagnostic?: { operationId?: string; requestId?: string; step?: number; invocationId?: string }
  ): Promise<ToolResult> 
{
    // Checked before dispatch: a stop during an earlier call must not start a later one.
    if (signal?.aborted) throw cancelled(signal.reason)
    const work = this._workspace.run(call, { signal, diagnostic })
    if (!signal) return work
    work.catch(() => undefined)
    let onAbort = () => undefined as void
    const stopped = new Promise<never>((_, reject) => 
{
      onAbort = () => reject(cancelled(signal.reason))
      signal.addEventListener("abort", onAbort, { once: true })
    })
    stopped.catch(() => undefined)
    try 
{
      return await Promise.race([work, stopped])
    }
 finally 
{
      signal.removeEventListener("abort", onAbort)
    }
  }

  /** What the server counted for a request: corrects the estimates and adds to the reply's totals. */
  private count(
    promptChars: number,
    promptTokens?: number,
    completionTokens?: number,
    contextUsage?: Omit<ToolLoopUsage, "promptTokens" | "completionTokens">
  ) 
{
    this._estimator.observe(promptChars, promptTokens)
    if (!promptTokens && !completionTokens &&
      contextUsage?.currentTokens === undefined &&
      contextUsage?.tokenLimit === undefined &&
      contextUsage?.aiCredits === undefined &&
      contextUsage?.premiumRequestCost === undefined &&
      contextUsage?.itemized === undefined) return
    if (promptTokens) this._usage.promptTokens = Math.max(this._usage.promptTokens ?? 0, promptTokens)
    if (completionTokens) this._usage.completionTokens = (this._usage.completionTokens ?? 0) + completionTokens
    if (contextUsage?.currentTokens !== undefined) this._usage.currentTokens = contextUsage.currentTokens
    if (contextUsage?.tokenLimit !== undefined) this._usage.tokenLimit = contextUsage.tokenLimit
    if (contextUsage?.systemTokens !== undefined) this._usage.systemTokens = contextUsage.systemTokens
    if (contextUsage?.conversationTokens !== undefined) this._usage.conversationTokens = contextUsage.conversationTokens
    if (contextUsage?.toolDefinitionsTokens !== undefined) this._usage.toolDefinitionsTokens = contextUsage.toolDefinitionsTokens
    if (contextUsage?.aiCredits !== undefined) this._usage.aiCredits = contextUsage.aiCredits
    if (contextUsage?.premiumRequestCost !== undefined) this._usage.premiumRequestCost = contextUsage.premiumRequestCost
    if (contextUsage?.itemized !== undefined) this._usage.itemized = contextUsage.itemized
    this._options.onUsage?.({ ...this._usage })
  }

  /**
   * Before a request: if it would not fit the model's context, trim the older
   * tool results out of the conversation, oldest first, until it is comfortably
   * inside. The newest step's results are the evidence for the next turn, so
   * they are cut to the room left, never to a preview; a result with too little
   * room left is replaced by a notice saying it was left out.
   */
  private async fit(extraChars: number, step: number, forced = false, trigger: CompactionTrigger = "proactive"): Promise<string | undefined>
  {
    const fitStartedAt = Date.now()
    let raw: number | ContextCapacity | undefined
    try 
{
      raw = await this._options.contextWindow?.()
    }
 catch 
{
      raw = undefined
    }
    const capacity = toCapacity(raw)
    const limits = this._options.generationLimits?.() ?? NO_GENERATION_LIMITS
    // The answer's cap and the reasoning allocation are held apart here, as they
    // are on the wire: the plan reserves each on its own and neither is read as
    // the other's. What the host resolved Auto to is already a figure by now.
    const outputCap =
      limits.maxOutputTokens > 0
        ? limits.maxOutputTokens
        : capacity?.outputTokens && capacity.outputTokens > 0
          ? capacity.outputTokens
          : 0
    const projectorSettings = typeof this._options.projectorSettings === "function" ? this._options.projectorSettings() : this._options.projectorSettings
    // The selected strategy resolves its trigger and target as percents of the capacity itself, so the
    // planner computes them against `window` and a configured percent never means a reduced budget's percent.
    const strategy = projectorSettings !== undefined ? resolveCompactionStrategy(projectorSettings.strategy) : undefined
    const marginPercent = this._options.estimationMarginPercent
    this._plan = capacity
      ? planContext(
          capacity.tokens,
          this._options.maxResultChars,
          outputCap,
          this._estimator.charsPerToken,
          this._reasoningBudget ?? 0,
          {
            marginShare: marginPercent === undefined ? undefined : marginPercent / 100,
            thresholdPercent: projectorSettings?.thresholdPercent,
            targetPercent: projectorSettings !== undefined && strategy !== undefined ? targetPercentFor(strategy, projectorSettings) : undefined,
            // The setting's own answer travels to the planner: an explicit reservation is held
            // only to the room beside the smallest usable prompt and the provider's stated
            // allowance; an automatic one to its sensible share of the window.
            outputAllowanceExplicit: limits.outputAllowanceExplicit === true && limits.maxOutputTokens > 0,
            providerOutputTokens: capacity.outputTokens !== undefined && capacity.outputTokens > 0 ? capacity.outputTokens : undefined
          }
        )
      : undefined
    const plan = this._plan
    // An explicit `/compact` request is its own trigger; the other forced callers name what forced them. The arm belongs
    // to the first boundary that can act on it: read where there is no capacity there is no plan to compact against, so
    // it would be spent unread - nothing reclaimed and nothing recorded. It stays armed for the next boundary, where the
    // compaction the user asked for actually happens.
    if (!capacity || !plan) return undefined
    const explicitRequest = this._options.forceCompaction?.() === true
    forced = forced || explicitRequest
    const effectiveTrigger: CompactionTrigger = explicitRequest ? "explicit" : trigger
    const estimate = () => this._estimator.tokens(charsOf(this._messages) + extraChars)
    const promptTokensBeforeCompaction = estimate()
    const sizeOf = (slot: ResultSlot) => textOf(this._messages[slot.message]?.content).length
    const newest = this._results.length ? this._results[this._results.length - 1].step : 0
    const before = new Map<ResultSlot, number>(this._results.map((slot) => [slot, sizeOf(slot)]))
    const changed = new Map<ResultSlot, ResultBudget["reason"]>()
    // What the boundary and the store decided for each result this request carries, read at planning time.
    // Recoverability is a store fact, so it is asked for whenever the boundary can answer it: whether compaction
    // is enabled must not decide whether evidence may be destroyed, or the hard-capacity path would destroy
    // bodies it has never proved anyone can recover.
    const facts = this._options.projectionFacts !== undefined ? await this.projectionFacts() : undefined
    this.plannedFacts = facts
    // A forced compaction crosses the trigger at once, but it reclaims to the room the plan actually holds:
    // the admission limit. Zeroing the trigger alone left the strategy's own target at zero, which no
    // "stop at target" phase can satisfy, so every prunable body was compacted in one operation.
    const forcedSettings = forced && projectorSettings
      ? { ...projectorSettings, thresholdPercent: 0, hysteresisPoints: 0, forcedTargetTokens: plan.admissionLimit }
      : projectorSettings
    const projection = this._options.project !== undefined && forcedSettings !== undefined
      ? this._options.project(this.projectSegments(facts), forcedSettings, { plan, estimator: this._estimator, overheadChars: extraChars, registeredTools: this._options.registeredTools })
      : undefined
    if (projection !== undefined) 
{
      const replaced = this.applyProjection(projection, changed)
      if (replaced) this._options.onTrim?.(replaced, estimate())
    }
    // Admission is a capacity question, so the hard admission boundary decides it whatever the projector decided.
    // The trigger is policy: staying above it never refuses a request that fits the admission limit.
    const fitAgainst = plan.admissionLimit
    // Bodies the hard-capacity path cannot recover afterwards: kept whole, counted, and reported as the cost.
    let preservedUnrecoverable = 0
    if (!plan.refused && estimate() > fitAgainst) 
{
      // The hard-capacity path obeys the same evidence contract as ordinary compaction: a body whose content
      // cannot be recovered afterwards is kept whole, and the cost is reported rather than paid by losing it.
      const passes: Array<(slot: ResultSlot) => boolean> = [(slot) => slot.step < newest - 1, (slot) => slot.step < newest]
      let trimmed = 0
      for (const eligible of passes) 
{
        for (const slot of this._results) 
{
          if (slot.trimmed || !eligible(slot)) continue
          // Trimming stops at the target compaction can actually reach: the configured target may sit above the
          // admission boundary, where stopping there would leave the request outside it and force the newest
          // evidence to be cut instead of compacted.
          if (estimate() <= plan.effectiveTargetTokens) break
          if (this.trim(slot) === "kept: evidence not recoverable") 
{
            preservedUnrecoverable++
            // Named per result, so keeping evidence has a visible cost in the diagnostics and not only a request reason.
            changed.set(slot, "kept: evidence not recoverable")
            continue
          }
          changed.set(slot, "older result trimmed")
          trimmed++
        }
        if (estimate() <= plan.admissionLimit) break
      }
      if (trimmed) this._options.onTrim?.(trimmed, estimate())
      if (trimmed) diagnosticEvent("agent", "context.compaction", {}, {
        reason: "context-limit",
        beforeTokens: this._estimator.tokens(charsOf(this._messages) + extraChars),
        afterTokens: estimate(),
        trimmedResults: trimmed,
        retainedInstructions: this._sections
      })
      for (const slot of this._results) 
{
        if (slot.trimmed || slot.step !== newest) continue
        const over = estimate() - plan.admissionLimit
        if (over <= 0) break
        const fate = this.cut(slot, over * this._estimator.charsPerToken)
        if (fate === "kept: evidence not recoverable") 
{
          preservedUnrecoverable++
          // Named per result, so keeping evidence has a visible cost in the diagnostics and not only a request reason.
          changed.set(slot, "kept: evidence not recoverable")
          continue
        }
        changed.set(slot, fate)
      }
    }
    for (const slot of this._results) 
{
      if (slot.step !== newest && !changed.has(slot)) continue
      const message = this._messages[slot.message]
      this._options.onBudget?.({
        id: slot.id,
        name: slot.name,
        budgeted: textOf(message?.content).length,
        reason: changed.get(slot) ?? (slot.omitted ? "omitted: no room" : "kept whole"),
        remainingTokens: Math.max(0, plan.admissionLimit - estimate()),
        retained: !slot.omitted,
        integrity: slot.integrity
      })
    }
    const used = estimate()
    const freshSlots = this._results.filter((slot) => slot.step === newest)
    const removedFrom = (reasons: ResultBudget["reason"][]) => 
{
      const slots = [...changed].filter(([, reason]) => reasons.includes(reason)).map(([slot]) => slot)
      const chars = slots.reduce((sum, slot) => sum + (before.get(slot) ?? 0) - sizeOf(slot), 0)
      return { results: slots.length, chars, tokens: this._estimator.tokens(chars) }
    }
    const olderResults = removedFrom(["older result trimmed"])
    const freshResults = removedFrom(["cut to remaining room", "omitted: no room"])
    const cut = freshSlots.filter((slot) => changed.get(slot) === "cut to remaining room").length
    const omitted = freshSlots.length - freshSlots.filter((slot) => !slot.omitted).length
    const exhausted = !plan.refused && used > plan.admissionLimit
    const reasons = [
      plan.refused,
      olderResults.results ? `${olderResults.results} older result(s) trimmed` : undefined,
      cut ? `${cut} fresh result(s) cut` : undefined,
      omitted ? `${omitted} fresh result(s) omitted` : undefined,
      plan.reservation.cannotFit
        ? `${OUTPUT_TOKENS_SETTING} asks ${plan.configuredOutputTokens} tokens for the reply, and ${plan.effectiveOutputTokens} is what fits beside a ${plan.admissionLimit}-token prompt budget${plan.reasoningTokens ? ` that a ${plan.reasoningTokens}-token reasoning budget leaves` : ""}. That is a reservation, not context in use.`
        : undefined,
      plan.reservation.explicit === true
        && capacity.outputTokens !== undefined && capacity.outputTokens > 0
        && plan.configuredOutputTokens > capacity.outputTokens
        ? `${OUTPUT_TOKENS_SETTING} asks ${plan.configuredOutputTokens} tokens for the reply, but the provider states a ${capacity.outputTokens}-token maximum output allowance; the reservation is held to that verified limit`
        : undefined,
      plan.threshold > plan.admissionLimit && !plan.refused
        ? `the configured trigger of ${plan.threshold} tokens sits above the ${plan.admissionLimit}-token admission boundary the configured margin and reservations leave; requests above the boundary are trimmed or held before the trigger acts`
        : undefined,
      plan.policyReconciliation,
      preservedUnrecoverable
        ? `${preservedUnrecoverable} result(s) kept whole because their content cannot be recovered afterwards; the request stays outside the ${plan.admissionLimit}-token admission boundary rather than losing that evidence`
        : undefined,
      exhausted ? "still over budget after trimming" : undefined
    ].filter((reason): reason is string => reason !== undefined)
    // One normal context record per inference request. Forced compactions (provider exhaustion, context-driven
    // truncation) are decisions inside a request: they are recorded through the diagnostics sink, not emitted as
    // extra request records, so a consumer sees exactly one record per request it made.
    if (!forced) this._options.onContext?.({
      request: step + 1,
      capacity: {
        tokens: capacity.tokens,
        source: capacity.source,
        confirmed: capacity.confirmed,
        assumed: capacity.assumed,
        basis: capacity.basis,
        advertised: capacity.advertised,
        slots: capacity.slots,
        ...(capacity.totalTokens === undefined ? {} : { totalTokens: capacity.totalTokens }),
        ...(capacity.promptTokens === undefined ? {} : { promptTokens: capacity.promptTokens }),
        ...(capacity.outputTokens === undefined ? {} : { outputTokens: capacity.outputTokens })
      },
      reserved: plan.reserved,
      reasoningTokens: plan.reasoningTokens,
      margin: plan.margin,
      promptBudget: plan.limit,
      estimatedPromptTokens: used,
      remainingTokens: plan.refused ? 0 : Math.max(0, plan.admissionLimit - used),
      utilizationPercent: Math.round((used / capacity.tokens) * 1000) / 10,
      threshold: plan.threshold,
      // The admission boundary is a capacity figure, reported apart from the planning budget and the policy trigger.
      admissionLimitTokens: plan.admissionLimit,
      projection: projection === undefined ? undefined : {
        enabled: projectorSettings?.enabled ?? false,
        thresholdPercent: projectorSettings?.thresholdPercent ?? 0,
        projectedThreshold: projection.threshold,
        // What compaction actually acts on and stops at, inside the admission boundary.
        effectiveThresholdTokens: projection.effectiveThresholdTokens,
        effectiveTargetTokens: projection.effectiveTargetTokens,
        targetTokens: projection.targetTokens,
        preservedUnrecoverable: projection.preservedUnrecoverable,
        removedStale: projection.removedStale,
        removedValid: projection.removedValid,
        compactedFavourites: projection.compactedFavourites,
        problems: projection.problems,
        reason: projection.reason,
        strategy: projection.strategy,
        targetPercent: projection.targetPercent,
        targetAchieved: projection.targetAchieved,
        ...(projection.shortfallReason === undefined ? {} : { shortfallReason: projection.shortfallReason })
      },
      fresh: { total: freshSlots.length, retained: freshSlots.length - omitted, cut, omitted },
      removed: { olderResults, freshResults },
      reason: reasons.length ? reasons.join("; ") : "none",
      exhausted,
      preservedUnrecoverable,
      effectiveThresholdTokens: plan.effectiveThresholdTokens,
      effectiveTargetTokens: plan.effectiveTargetTokens,
      ...(plan.policyReconciliation === undefined ? {} : { policyReconciliation: plan.policyReconciliation }),
      configuredOutputTokens: plan.configuredOutputTokens,
      effectiveOutputTokens: plan.effectiveOutputTokens,
      outputCapped: plan.outputCapped,
      outputAllowanceExplicit: plan.reservation.explicit === true
    })
    // A compaction ran when the machinery acted, or when it decided above the trigger and reclaimed nothing. Recording
    // only what was reclaimed hides the fact an operator most needs: a compaction that reclaimed nothing is why the
    // request stayed at the boundary, and its shortfall is the only honest account of that.
    const projectionCounts = projection === undefined ? 0 : projection.removedStale + projection.removedValid + projection.compactedFavourites
    const removedBodies = olderResults.results + freshResults.results
    const compactionRan =
      removedBodies > 0 ||
      (projection !== undefined && (projectionCounts > 0 || projection.references.length > 0 || projection.crossed || forced))
    if (this._options.contextDiagnostics !== undefined && compactionRan)
    {
      this._options.contextDiagnostics.recordCompaction({
        strategy: projectorSettings?.strategy ?? "not-configured",
        trigger: effectiveTrigger,
        promptTokensBefore: promptTokensBeforeCompaction,
        promptTokensAfter: used,
        requestedTargetTokens: projection?.targetTokens ?? plan.target,
        tokensReclaimed: Math.max(0, promptTokensBeforeCompaction - used),
        referencesCreated: projection?.references.length ?? 0,
        bodiesRemoved: removedBodies,
        staleRemoved: projection?.removedStale ?? 0,
        validRemoved: projection?.removedValid ?? 0,
        favouritesCompacted: projection?.compactedFavourites ?? 0,
        protectedRetained: projection === undefined ? 0 : projection.segments.filter((segment) => segment.reason === "protected_by_rule_0").length,
        durationMs: Date.now() - fitStartedAt,
        targetAchieved: projection?.targetAchieved ?? used <= plan.target,
        ...(projection?.shortfallReason === undefined ? {} : { shortfallReason: projection.shortfallReason }),
        ...(projection !== undefined && projection.problems.length > 0 ? { problems: projection.problems } : {})
      })
    }
    if (plan.refused)
    {
      return `Context admission refused: ${plan.refused}`
    }
    if (used > plan.admissionLimit)
    {
      // The actual capacity limitation, with every configured reservation named: what the capacity
      // holds, what the operator reserved, and what is left for the prompt.
      return `Context admission refused: the rebuilt request is estimated at ${used} prompt tokens. The ${capacity.tokens}-token context capacity holds back ${plan.reserved} reserved tokens${plan.margin > 0 ? ` and a ${plan.margin}-token estimation margin` : ""}, leaving ${plan.admissionLimit} for the prompt. Existing evidence remains retrievable with the evidence lookup mechanism.`
    }
    return undefined
  }

  /** The request as §4.6's segments. What the loop cannot know - what the boundary decided for a record and whether the store can still answer content for it - is filled in by the caller that supplies the projector. */
  private projectSegments(facts?: Map<string, EvidenceProjectionFacts>): ProjectedSegment[] 
{
    return this._messages.map((message, index) => 
{
      const slot = this._results.find((result) => result.message === index)
      // A tool message this reply did not produce is history an earlier reply exchanged, carried into this
      // conversation by construction. It is evidence the pipeline decides about, not a user instruction the
      // reply is answering: reading it as a user turn would make it protected by what it is and hide it from
      // every tier, which is silent reduction wearing the dress of protection.
      const historical = slot === undefined && message.role === "tool"
      const kind: SegmentKind = slot !== undefined || historical
        ? "evidence_projection"
        : message.role === SYSTEM ? "system_policy" : message.role === ASSISTANT ? "assistant_reply" : "user_instruction"
      const chars = textOf(message.content).length
      const callId = (message as { tool_call_id?: string }).tool_call_id
      // The identity the delivered result names for itself, read as found. Where none is named the id stays
      // unknown, so the projector cannot read the body as recoverable and keeps it rather than replacing it
      // with a notice the store cannot answer.
      const observationId = slot?.observationId ?? observedResultId(textOf(message.content))
      const factsFor = observationId === undefined ? undefined : facts?.get(observationId)
      return {
        // A message the reply did not produce is named by its position, counted the way the projection counts
        // positions - one past the array index - so a reference lands on the message it belongs to, not the one before it.
        id: slot?.id ?? `turn${index + 1}`,
        kind,
        ...(observationId === undefined ? {} : { observationId }),
        ...(factsFor === undefined ? {} : factsFor),
        protected: !prunableOf(kind),
        favourite: factsFor?.favourite ?? false,
        ageOrder: index + 1,
        chars,
        tokens: this._estimator.tokens(chars),
        relevance: 0,
        ...(callId === undefined ? {} : { callId })
      }
    })
  }

  /** The boundary's facts for the results this request carries. An unavailable boundary leaves every fact unknown, which the projector must not read as current or retained.
 */
  private async projectionFacts(): Promise<Map<string, EvidenceProjectionFacts> | undefined> 
{
    // Every id this request carries, including the identity a historical result names for itself: a fact is
    // asked for what the request holds, not only for what this reply produced.
    const ids = this._messages.map((message, index) => {
      const slot = this._results.find((result) => result.message === index)
      return slot?.observationId ?? observedResultId(textOf(message.content))
    }).filter((id): id is string => id !== undefined)
    if (this._options.projectionFacts === undefined || ids.length === 0) return undefined
    try 
{
      return await this._options.projectionFacts(ids)
    }
 catch (error) 
{
      logger.warn(`[Context] projector facts unavailable: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /** A body the projector decided against is replaced by its bounded reference inside the same message, never dropped, so each call keeps the result it produced. */
  private applyProjection(projection: ProjectionResult, changed: Map<ResultSlot, ResultBudget["reason"]>): number 
{
    const slotOf = new Map<string, ResultSlot>()
    for (const slot of this._results) slotOf.set(slot.id, slot)
    let replaced = 0
    for (const segment of projection.segments) 
{
      if (segment.decision === undefined || segment.decision === "kept" || segment.decision === "removed") continue
      const reference = projection.references.find((entry) => entry.segmentId === segment.id)
      if (reference === undefined) continue
      const slot = slotOf.get(segment.id)
      if (slot === undefined) 
{
        const index = Number(segment.id.slice(4)) - 1
        const message = this._messages[index]
        if (message === undefined) continue
        this.replace(index, { ...message, content: reference.text } as ChatMessage)
        replaced++
        continue
      }
      const parts = this.split(slot)
      if (parts === undefined) continue
      slot.integrity = {
        ...(slot.integrity ?? { status: "complete" }),
        status: "partial",
        truncation: { stage: "context_compaction", reason: "replaced by an evidence reference", omittedChars: parts.output.length }
      }
      this.rewrite(slot, reference.text)
      changed.set(slot, "replaced by an evidence reference")
      replaced++
    }
    return replaced
  }

  /** What the conversation pays for one result, as delivered: the body, its integrity line and any wrapper. */
  private sizeOf(slot: ResultSlot): number
  {
    return textOf(this._messages[slot.message]?.content).length
  }

  /** A result's output as the conversation holds it, apart from the folder's instructions and any text after it. */
  /** A result's output as the conversation holds it, apart from the folder's instructions and any text after it. */
  private split(slot: ResultSlot) 
{
    const message = this._messages[slot.message]
    if (!message) return undefined
    const whole = textOf(message.content)
    const after = slot.after && whole.endsWith(slot.after) ? slot.after : ""
    const text = whole.slice(0, whole.length - after.length)
    const body = message.role === "tool" ? text : text.replace(/^<tool_result[^>]*>\n/, "").replace(/\n<\/tool_result>$/, "")
    // Instructions hold for the whole reply, so they outlast the output they came with.
    const preface = slot.preface && body.startsWith(slot.preface) ? slot.preface : ""
    const output = preface ? body.slice(preface.length).trimStart() : body
    return { message, after, preface, output: stripResultIntegrity(output) }
  }

  private rewrite(slot: ResultSlot, output: string) 
{
    const parts = this.split(slot)
    if (!parts) return
    // A body the compaction rewrote must still name the record it came from, even when it was complete when
    // recorded and only became partial here: the reference is what retrieval is pointed at later.
    const envelope = slot.integrity === undefined || slot.observationId === undefined || slot.observationId === ""
      ? slot.integrity
      : { ...slot.integrity, observationId: slot.observationId }
    const outputWithIntegrity = envelope ? withResultIntegrity(output, envelope) : output
    const kept = parts.preface ? `${parts.preface}\n\n${outputWithIntegrity}` : outputWithIntegrity
    const { message, after } = parts
    this.replace(slot.message, (
      message.role === "tool" ? { ...message, content: kept } : { ...message, content: toolResultMessage(slot.name, kept) + after }
    ) as ChatMessage)
    slot.trimmed = true
  }

  /** Adds a message to the conversation, and to this reply's tool transcript. */
  private keep(message: ChatMessage) 
{
    this._messages.push(message)
    this._turn.push(message)
  }

  /** Replaces a message of the conversation, and of this reply's tool transcript when it is kept there. */
  private replace(at: number, message: ChatMessage) 
{
    const previous = this._messages[at]
    this._messages[at] = message
    const kept = this._turn.indexOf(previous)
    if (kept !== -1) this._turn[kept] = message
  }

  /** Trims an older result, or keeps it whole when its content cannot be recovered afterwards. */
  private trim(slot: ResultSlot): ResultBudget["reason"] 
{
    const parts = this.split(slot)
    if (!parts) return "kept whole"
    // The hard-capacity path obeys the same contract as ordinary compaction: a body whose content cannot be
    // recovered afterwards is not replaced by a notice naming no identity the store can answer, because that
    // destroys the evidence for good. Keeping it and reporting the capacity cost is the truthful alternative.
    if (!this.recoverableOf(slot)) return "kept: evidence not recoverable"
    slot.integrity = {
      ...(slot.integrity ?? { status: "complete" }),
      status: slot.integrity?.status === "omitted" ? "omitted" : "partial",
      truncation: {
        stage: "context_compaction",
        reason: "older result trimmed",
        omittedChars: parts.output.length
      }
    }
    this.rewrite(slot, trimmedResult(parts.output, this.guidanceFacts(slot, "executed", "retrieve"), NOTICE_GUIDANCE_CHARS))
    return "older result trimmed"
  }

  /**
   * Cuts a fresh result to the room it is owed, or leaves it out with a notice when too little would remain.
   * What the context pays for a result is the message it is delivered as, not the body: the integrity line and the
   * tool-result wrapper are part of the notice's real cost. So the cut is refined against what was measured, and
   * a body too small to be worth carrying is left out rather than cut to nothing.
   */
  private cut(slot: ResultSlot, excess: number): ResultBudget["reason"]
  {
    const parts = this.split(slot)
    if (!parts) return "kept whole"
    // A short result costs little, and is often a notice the model needs, such as a refused repeat.
    if (parts.output.length <= MIN_FRESH_CHARS) return "kept whole"
    if (!this.recoverableOf(slot)) return "kept: evidence not recoverable"
    const facts = this.guidanceFacts(slot, "executed", "retrieve")
    // What this result must cost once delivered, for the reclamation to be what was asked for.
    const target = this.sizeOf(slot) - Math.ceil(excess)
    let room = parts.output.length - Math.ceil(excess)
    for (let attempt = 0; attempt < 4; attempt++)
    {
      const delivered = fitResultDelivered(parts.output, room, facts, NOTICE_GUIDANCE_CHARS)
      if (delivered === undefined) return this.leaveOut(slot, parts.output.length)
      slot.integrity = {
        ...(slot.integrity ?? { status: "complete" }),
        status: "partial",
        truncation: {
          stage: "context_compaction",
          reason: "cut to remaining context room",
          omittedChars: parts.output.length - room
        }
      }
      this.rewrite(slot, delivered)
      if (this.sizeOf(slot) <= target) return "cut to remaining room"
      // The envelope spent more than the body saved, so give back what it spent.
      room = room - (this.sizeOf(slot) - target)
    }
    return this.leaveOut(slot, parts.output.length)
  }

  /** Leaves a result out with a bounded notice naming what was lost and how to get it back. */
  private leaveOut(slot: ResultSlot, chars: number): ResultBudget["reason"]
{
    if (!this.recoverableOf(slot)) return "kept: evidence not recoverable"
    slot.integrity = {
      ...(slot.integrity ?? { status: "complete" }),
      status: "omitted",
      truncation: {
        stage: "context_compaction",
        reason: "fresh result omitted for lack of room",
        omittedChars: chars
      }
    }
    this.rewrite(
      slot,
      `[Not included: this result (${chars} characters) did not fit in the model's context. ${this.trimGuidance(slot, "executed", "retrieve")}]`
    )
    slot.omitted = true
    return "omitted: no room"
  }

  /** The facts the boundary and the store gave for the results this request planned, kept so a notice can say what is actually held. */
  private plannedFacts?: Map<string, EvidenceProjectionFacts>

  /**
   * Whether this result's content can still be recovered after it is compacted, judged exactly as the projector
   * judges it: an observation the store can answer, or a derived record that is one. Unknown is not read as yes,
   * so an unproven identity is never recovered by a notice that claims retrieval.
   */
  private recoverableOf(slot: ResultSlot): boolean 
{
    if (slot.observationId === undefined || slot.observationId === "") return false
    const known = this.plannedFacts?.get(slot.observationId)
    return known?.retrievable === true || known?.derivedRecordId !== undefined
}
  /** The facts a message may state for one result: only what this reply has, never what it assumes. */
  private guidanceFacts(slot: ResultSlot, execution: GuidanceExecution, action: GuidanceAction): GuidanceFacts | undefined 
{
    const tools = this._options.registeredTools
    if (tools === undefined) return undefined
    const known = slot.observationId === undefined || slot.observationId === "" ? undefined : this.plannedFacts?.get(slot.observationId)
    const runs = known?.storedRange !== undefined ? [known.storedRange] : known?.consolidatedCoverage ?? []
    // Whether recovery is possible is proved by the store's own answer, never assumed (Rule 6).
    const proven = known?.retrievable === true || known?.derivedRecordId !== undefined
    return {
      trigger: "the result is not carried in this request",
      execution,
      retained: known?.retrievable && runs.length > 0 ? "full" : "prefix",
      ...(slot.observationId === undefined || slot.observationId === "" ? {} : { observationIds: [slot.observationId] }),
      ...(runs.length === 0 ? {} : { coverage: { runs, gaps: [] } }),
      freshness: known?.validity === "superseded" ? "historical" : known?.validity ?? "unknown",
      registeredTools: tools,
      // Retrieval is named only when recovery is proved; an unproven result is sent to a fresh read instead,
      // because claiming retrieval for content the store cannot serve is what Rule 6 forbids.
      action: proven ? action : action === "retrieve" ? "acquire" : action
    }
  }
  /** What a result that is not carried in this request gets said about it: only what the store and the reply actually have. */
  private trimGuidance(slot: ResultSlot, execution: "executed" | "not_run", action: "retrieve" | "acquire"): string
  {
    const facts = this.guidanceFacts(slot, execution, action)
    // Bounded so a notice says what is held and how to get it back without costing the room it reports.
    return facts === undefined ? "Run the tool again if you need it." : compactGuidanceFor(facts, NOTICE_GUIDANCE_CHARS)
  }


  /**
   * Tool-produced image evidence beside the result it came from: image parts in the
   * model's request, labelled as tool-produced so they are never misattributed to the
   * user, and never base64 text in the textual context. Bounded per result; overflow
   * is named in the note rather than sent.
   */
  private deliverToolImages(result: ToolResult, toolName: string, invocationId: string): void
  {
    const images = result.images ?? []
    if (!images.length) return
    const carried = images.slice(0, MAX_TOOL_IMAGES_PER_RESULT)
    const overflow = images.length - carried.length
    const note = `Image evidence from ${toolName} (${invocationId}): ${carried.map((image) => `${image.description ?? image.mimeType} · ${image.byteLength} bytes`).join("; ")}${overflow > 0 ? `; ${overflow} further image(s) not delivered` : ""}. Tool-produced, not user-attached.`
    if (this._options.deliverToolImages === false)
    {
      this.keep({ role: USER, content: `${note} Captured but not delivered: this request is configured without image delivery to the model.` })
      return
    }
    const parts: Array<Record<string, unknown>> = [
      { type: "text", text: note },
      ...carried.map((image) => ({ type: "image_url", image_url: { url: image.data } }))
    ]
    this.keep({ role: USER, content: parts } as unknown as ChatMessage)
  }
  /** The calls made and what they returned, cut to a size worth carrying into the next turn. */
  private notes(): string | undefined 
{
    if (!this._record.length) return undefined
    const budget = this._plan?.notesChars ?? 6000
    const each = Math.max(200, Math.min(1200, Math.floor(budget / this._record.length) - 100))
    const blocks = this._record.map((entry) =>
      "said" in entry
        ? `The user, while you worked: ${clipTo(entry.said, each)}`
        : `${entry.name} ${clipTo(JSON.stringify(entry.args), 240)}\n${clipTo(entry.output, each)}`
    )
    // The latest calls say where the work stands; when not all fit, they stay.
    while (blocks.length > 1 && blocks.join("\n\n").length > budget) blocks.shift()
    return clipTo(blocks.join("\n\n"), budget)
  }

  private show(content: string): ChatChunk 
{
    this._shown += content
    return { content }
  }

  /** Tells the user the host stopped the request; no finished reply is written after it. */
  private *stopped(stop: GenerationStopped): Generator<ChatChunk> 
{
    this._options.onGenerationStop?.(stop)
    yield this.show(`${this._shown.trim() ? "\n\n" : ""}${generationStopNotice(stop)}`)
  }

  private nativeCalls(toolCalls: ChatToolCall[] | undefined): PendingCall[] 
{
    const assembled = assembleNativeToolCallFragments(toolCalls)
    return assembled.slice(0, MAX_CALLS_PER_REPLY).map((raw) => 
{
      const call = parseArguments(raw, this._options.abe ?? DEFAULT_ABE_POLICY)
      // What goes back to the server must parse there too: fluency.js and
      // Ollama both read the arguments as JSON, so mended ones go back mended.
      if ("error" in call) 
{
        diagnosticEvent("toolcalls", "abe.argument.parse", {
          step: 0,
          provider: this._options.provider
        }, { outcome: "parsing_failed", toolName: raw.name, encoding: call.encoding, profiles: call.profiles, encodingProfile: this._options.abe?.preferred, detail: call.detail ?? call.error })
        return { raw: { ...raw, arguments: "{}" }, error: call.error, detail: call.detail, written: raw.arguments }
      }
      diagnosticEvent("toolcalls", "abe.argument.parse", {
        step: 0,
        provider: this._options.provider
      }, { outcome: "parsed", toolName: raw.name, encoding: call.encoding, profiles: call.profiles, encodingProfile: this._options.abe?.preferred, generatedArgumentSize: raw.arguments.length })
      return { raw: strictJson(raw.arguments) ? raw : { ...raw, arguments: JSON.stringify(call.args) }, call, written: raw.arguments }
    })
  }

  private textCall(found: FoundCall | undefined, reply: { text: string }, step: number): PendingCall[] 
{
    if (!found) return []
    if (found.call) found.call = nameArguments(found.call, this._workspace.tools)
    const written = reply.text.slice(found.start, found.end)
    const unread = found.call ? {} : { detail: found.detail }
    if (this._mode === "native") 
{
      // Carried on as a native call, so the conversation stays in one form.
      reply.text = reply.text.slice(0, found.start).trimEnd()
      const raw = {
        id: `call_text_${step}`,
        name: found.call?.name ?? "unknown",
        arguments: JSON.stringify(found.call?.args ?? {})
      }
      return [{ raw, call: found.call, error: found.error, written, ...unread }]
    }
    // Only what the model wrote up to the end of its call goes back to it.
    reply.text = reply.text.slice(0, found.end)
    return [{ call: found.call, error: found.error, written, ...unread }]
  }

  /** The reply that made the calls, and their results, join the conversation. */
  private remember(
    calls: PendingCall[],
    results: ToolResult[],
    text: string,
    found: FoundCall | undefined,
    step: number,
    reasoning?: string
  ): ResultSlot[] 
{
    const slot = (name: string, preface: string | undefined, id: string, result?: ToolResult): ResultSlot => ({
      id,
      message: this._messages.length,
      step,
      name,
      ...(result?.integrity ? { integrity: result.integrity } : {}),
      ...(result?.rawIntegrity ? { rawIntegrity: result.rawIntegrity } : {}),
      ...(result?.rawOutput ? { rawOutput: result.rawOutput } : {}),
      ...(result?.observationId ? { observationId: result.observationId } : {}),
      trimmed: false,
      ...(preface ? { preface } : {})
    })
    const slots: ResultSlot[] = []
    if (this._mode === "native") 
{
      const assistant: ChatMessage = {
        role: ASSISTANT,
        // Some OpenAI-compatible servers reject `null` for assistant content
        // when tool calls are present; use an empty string instead.
        content: text.trim() ? text : "",
        tool_calls: calls.map(({ raw }) => ({
          id: raw!.id,
          type: "function" as const,
          function: { name: raw!.name, arguments: raw!.arguments }
        }))
      }
      if (reasoning) assistant.reasoning = reasoning
      this.keep(assistant)
      calls.forEach(({ raw }, i) =>
      {
        slots.push(slot(raw!.name, results[i].preface, `${step}.${i}`, results[i]))
        this.keep({ role: "tool", tool_call_id: raw!.id, content: modelVisibleToolResult(results[i]) } as ChatMessage)
        this.deliverToolImages(results[i], raw!.name, `${step}.${i}`)
      })
      this._results.push(...slots)
      return slots
    }
    const name = calls[0].call?.name ?? "error"
    // A call read before its closing marker arrived is recorded closed.
    this.keep({ role: ASSISTANT, content: found?.unclosed ? `${text.trimEnd()}\n${found.unclosed}` : text })
    slots.push(slot(name, results[0].preface, `${step}.0`, results[0]))
    this._results.push(...slots)
    this.keep({ role: USER, content: toolResultMessage(name, modelVisibleToolResult(results[0])) })
    this.deliverToolImages(results[0], name, `${step}.0`)
    return slots
  }
}

/** `client`, with the workspace's tools available to `chat()`. */
export const withTools = (
  client: InferenceClient,
  workspace: WorkspaceTools,
  options: ToolLoopOptions = {}
): InferenceClient => ({
  id: client.id,
  capabilities: () => client.capabilities(),
  models: (o) => client.models(o),
  fim: (request, o) => client.fim(request, o),
  embeddings: (request, o) => client.embeddings(request, o),
  chat: (request, o) => new ToolLoop(client, workspace, options).run(request, o)
})
