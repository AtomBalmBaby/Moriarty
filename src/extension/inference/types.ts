/**
 * The contract between moriarty's features and whatever serves their models.
 *
 * A feature asks for a capability ("stream me a completion for this prompt",
 * "embed these texts") and an adapter behind `InferenceProvider` turns that
 * into what its server or SDK wants. Nothing above this layer knows a route,
 * a request body or a response shape, so a new backend is a new adapter and
 * nothing else.
 */
import type { ShieldReport } from "../../common/secret-shield"
import { ChatCompletionMessage, FimContextFile } from "../../common/types"

import type { InferencePhase } from "./progress"
import type { RepetitionConfig } from "./repetition"
import type { InferenceTraceContext } from "./trace"

export type InferenceCapability = "fim" | "chat" | "embeddings"

export const INFERENCE_CAPABILITIES: InferenceCapability[] = [
  "fim",
  "chat",
  "embeddings"
]

/** A model as a provider advertises it, in moriarty's terms. */
export interface InferenceModel {
  id: string
  name: string
  capabilities: InferenceCapability[]
  model?: string
  contextWindow?: number
  /** Provider-reported combined context capacity, distinct from usable prompt input. */
  totalContextWindow?: number
  /** Provider-reported usable prompt/input allowance after output reservation. */
  promptContextWindow?: number
  /** Provider-reported maximum output/completion allowance. */
  maxOutputTokens?: number
  /** Provider-advertised context tiers, for example default and long_context. */
  supportedContextTiers?: string[]
  billing?: CopilotModelBilling
}

export interface CopilotModelBilling {
  unit?: "ai_credits" | "nano_aiu"
  batchSize?: number
  refreshedAt?: number
  raw: {
    inputPrice?: number
    outputPrice?: number
    cacheReadPrice?: number
    cacheWritePrice?: number
    cacheWrite1hPrice?: number
  }
  perMillion?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    cacheWrite1h?: number
  }
  longContext?: {
    batchSize?: number
    raw: {
      inputPrice?: number
      outputPrice?: number
      cacheReadPrice?: number
      cacheWritePrice?: number
      cacheWrite1hPrice?: number
    }
  }
  multiplier?: number
  discountPercent?: number
  /**
   * The backend model behind a gateway alias, when the listing comes from a
   * gateway. The alias can be called anything; this is what decides the
   * fill-in-the-middle prompt format on the developer's side.
   */
  model?: string
}

export interface InferenceOptions {
  trace?: InferenceTraceContext
  /**
   * Aborting stops the request. A stream being read at the time throws a
   * `cancelled` error; one already finished, or one the consumer stopped
   * reading, does nothing.
   */
  signal?: AbortSignal
  /**
   * Called by a provider that chooses among several backends per request
   * (a pool of teammates' machines, say) with the name of the one it
   * used, so the host can record it. Most providers never call it.
   */
  onBackend?(name: string): void
  /**
   * Called before sending when the secret shield replaced credentials in
   * the request, with what kinds and how many (never the values).
   */
  onShield?(report: ShieldReport[]): void
  /**
   * Thresholds for the provider-independent repetition guard. Left out, the
   * shared defaults apply; a feature may pass its own without any adapter
   * knowing about repetition at all.
   */
  repetition?: RepetitionConfig
}

export interface FimStructuredContext {
  language?: string
  fileName?: string
  repoName?: string
  prefix: string
  suffix: string
  files?: FimContextFile[]
}

export interface FimRequest {
  model: string
  /** The hole as the model expects it: prefix, suffix and template applied. */
  prompt: string
  /** The raw sides of the hole, for providers with a native FIM endpoint. */
  prefix?: string
  suffix?: string
  /**
   * Provider-neutral context for instruction models that should not receive
   * provider-specific FIM marker dialects.
   */
  context?: FimStructuredContext
  stop?: string[]
  /** Cap on generated tokens. Unset or negative means the server's default. */
  maxTokens?: number
  temperature?: number
  /** How long to keep the model loaded afterwards, on servers that ask. */
  keepAlive?: string | number
  /**
   * For models that only fill the hole as a chat turn: the chat `prompt` was
   * rendered from. Chat endpoints send these; completion endpoints send
   * `prompt`, which already carries the model's chat template.
   */
  messages?: ChatMessage[]
}

/**
 * What a backend said it spent, when it says. Only ever reported, never
 * estimated: a backend that stays silent leaves this undefined.
 */
export interface InferenceUsage {
  promptTokens?: number
  completionTokens?: number
  currentTokens?: number
  tokenLimit?: number
  systemTokens?: number
  conversationTokens?: number
  toolDefinitionsTokens?: number
  /** Provider-reported AI-credit or nano-AIU consumption. Never convert into USD. */
  aiCredits?: {
    status?: string
    nanoAiu?: number
    totalNanoAiu?: number
  }
  /** Legacy premium-request accounting only; never interpret as monetary cost. */
  premiumRequestCost?: number
  /** Itemized provider usage details, when reported. */
  itemized?: Array<{
    model?: string
    tokenType: string
    tokenCount: number
    batchSize?: number
    costPerBatch?: number
  }>
}

/** Provider-reported prompt progress carried by llama.cpp-compatible `prompt_progress` events. */
export interface InferencePromptProgress {
  total: number
  cache: number
  processed: number
  timeMs: number
}

export interface FimChunk {
  text: string
  /** Usually on the last chunk, from backends that count. */
  usage?: InferenceUsage
}

/**
 * The conversation shape the webview builds and history stores. It follows
 * the common role/content convention; adapters map it to their own API.
 */
export type ChatMessage = ChatCompletionMessage

/** A tool the model may call, described by a JSON schema for its arguments. */
export interface ChatToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** A call the model made natively: `arguments` is the JSON text it wrote. */
export interface ChatToolCall {
  id: string
  name: string
  arguments: string
}

export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  /** Strata-only shared-prefix checkpoint for an experimental continuation. */
  strataPrefix?: { messages: number }
  /**
   * Tools offered through the server's own tool-calling, on providers that
   * have it (OpenAI-compatible routes). Calls come back as `toolCalls`.
   */
  tools?: ChatToolDefinition[]
  maxTokens?: number
  temperature?: number
  /**
   * `false` asks a reasoning model not to think before answering, on
   * backends that take the request (Ollama). Others ignore it.
   */
  think?: boolean
  /**
   * How long a reasoning model may think before answering. Provider adapters
   * normalize or omit this for their supported request dialect.
   */
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
  /**
   * How many tokens the model may spend thinking, as a count, for the providers
   * that are asked that way. It is separate from `maxTokens`, which is the
   * answer's own allowance; adapters combine them where the server counts both.
   */
  reasoningBudgetTokens?: number
  /**
   * `json` asks the server for a JSON object (structured output) where the
   * provider supports it. Servers that refuse it get the plain request.
   */
  responseFormat?: "json"
}

/**
 * Why a chat ended, when the backend says: `stop` is the model's own end,
 * `length` the output cap (`maxTokens` or the server's) cutting it off.
 */
export type ChatFinishReason = "stop" | "length"

/** Live status of an operation recovering a lost provider connection. */
export interface ReconnectionStatus {
  /** The reconnection attempt number, starting at 1. */
  attempt: number
  /** Milliseconds until the next attempt begins. */
  nextAttemptMs: number
  /** The actual underlying transport failure. */
  error: string
}

export interface ChatChunk {
  content: string
  /** Provider-neutral continuation state used by the live operation widget. */
  phase?: InferencePhase
  /** Live reconnection status, shown in place on the operation widget. */
  reconnection?: ReconnectionStatus
  /** Usually on the last chunk, from backends that count. */
  usage?: InferenceUsage
  /** Structured provider prompt progress, used in place of visible output as a health signal. */
  promptProgress?: InferencePromptProgress
  /** A reasoning model's thinking, when the backend streams it apart from the answer. */
  reasoning?: string
  /** The tool-loop request a reasoning chunk came from; each request is a separate round of thinking. */
  reasoningStep?: number
  /** On the last chunk, from backends that say why they stopped. */
  finishReason?: ChatFinishReason
  /** The model's tool calls, whole, once the reply that made them has ended. */
  toolCalls?: ChatToolCall[]
  /** Native tool calls as argument fragments arrive, for live preparation inspection. */
  toolCallPreparations?: ChatToolCall[]
}

export interface EmbeddingRequest {
  model: string
  input: string | string[]
}

export interface EmbeddingResponse {
  /** One vector per input, in input order. */
  vectors: number[][]
  usage?: InferenceUsage
}

/**
 * Every capability streams: a provider that only answers whole yields once.
 * The consumer reads with `for await` either way.
 */
export type InferenceStream<T> = AsyncIterable<T>

/**
 * What an adapter implements. Only `capabilities()` is required; a provider
 * that cannot do a job leaves the method out and the layer refuses the call
 * with an `unsupported-capability` error before anything is sent.
 */
export interface InferenceProvider {
  /** The provider kind being served, e.g. `ollama` or `anthropic`. */
  readonly id: string

  capabilities(): InferenceCapability[]

  models?(options?: InferenceOptions): Promise<InferenceModel[]>

  fim?(request: FimRequest, options?: InferenceOptions): InferenceStream<FimChunk>

  chat?(
    request: ChatRequest,
    options?: InferenceOptions
  ): InferenceStream<ChatChunk>

  embeddings?(
    request: EmbeddingRequest,
    options?: InferenceOptions
  ): Promise<EmbeddingResponse>
}

/**
 * What the registry hands a feature: every method present, so the caller
 * never checks for one. Asking for a capability the provider lacks throws
 * `unsupported-capability`; any other failure arrives as an `InferenceError`.
 */
export type InferenceClient = Required<InferenceProvider>
