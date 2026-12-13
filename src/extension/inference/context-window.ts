/**
 * How many tokens the model behind a provider can hold, as far as its
 * server will say.
 *
 * A local server decides this when it loads the model, and it is often far
 * less than the model was trained for (Ollama loads 4k to 32k unless told
 * otherwise), so the only honest source is the server itself. A size is
 * confirmed when the server reports the context it runs with; a model's own
 * maximum is advertised only. A hosted API is not asked. When nothing is
 * confirmed, the fallback applies and the result is marked unconfirmed.
 *
 * Asking is cheap but not free, so an answer is kept for a short while. An
 * answer that confirmed nothing (Ollama before the model's first request) is
 * asked again sooner.
 */
import { API_PROVIDERS } from "../../common/constants"
import { deadline } from "../../common/deadline"
import { logger } from "../../common/logger"
import { getProviderOrigin, isOpenAICompatibleProvider } from "../../common/provider-validation"
import { MoriartyProvider } from "../../common/types"
import { ConfirmedCapacity, ContextCapacity, FALLBACK_CONTEXT_TOKENS, SUPPORTED_CONTEXT_TOKENS } from "../tools/budget"

import { providerRegistry } from "./registry"

const KEEP_CONFIRMED_MS = 30_000
const KEEP_UNCONFIRMED_MS = 3000
const ASK_TIMEOUT_MS = 1500
/** How much of a failed probe's body is put in the log. */
const PROBE_DETAIL_CHARS = 200
/** Far above any window in use; a larger number is taken as malformed. */
const MAX_PLAUSIBLE_TOKENS = 10_000_000

/** What one server said about a model's context. */
export interface ServerProbe {
  confirmed: ConfirmedCapacity[]
  advertised?: number
  slots?: number
  reasoningEfforts?: Array<"none" | "low" | "medium" | "high" | "xhigh">
  promptTokens?: number
  totalTokens?: number
  outputTokens?: number
  supportedContextTiers?: string[]
}

export type ContextSetting =
  | { mode: "auto" }
  | { mode: "override"; tokens: number }
  | { mode: "invalid"; value: string }

export const CHAT_CONTEXT_WINDOW_SETTING = "chatContextWindow"
export const CHAT_CONTEXT_FALLBACK_SETTING = "chatContextFallback"

export interface ContextOptions {
  setting: unknown
  fallback: unknown
}

interface Known {
  probe: ServerProbe
  at: number
}

let clock = () => Date.now()

const known = new Map<string, Known>()

const keyOf = (provider: MoriartyProvider) =>
  [
    provider.apiProtocol ?? "",
    provider.apiHostname ?? "",
    provider.apiPort ?? "",
    provider.apiPath ?? "",
    provider.modelName,
    provider.provider === API_PROVIDERS.Copilot
      ? provider.copilotContextTier || "default"
      : ""
  ].join("|")

const originOf = (provider: MoriartyProvider) =>
  getProviderOrigin({ ...provider, apiHostname: provider.apiHostname || "localhost" })

/** Every failed probe is logged with its URL and reason; the API key is never logged. */
const ask = async (provider: MoriartyProvider, url: string, body?: unknown): Promise<unknown> => 
{
  const { signal, done } = deadline(ASK_TIMEOUT_MS)
  try 
{
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal
    })
    const text = await response.text()
    if (!response.ok) 
{
      const detail = text.trim().slice(0, PROBE_DETAIL_CHARS)
      logger.warn(`[Context] ${url} answered HTTP ${response.status}${detail ? `: ${detail}` : ""}`)
      return undefined
    }
    try 
{
      return JSON.parse(text)
    }
 catch 
{
      logger.warn(`[Context] ${url} answered HTTP ${response.status} without JSON`)
      return undefined
    }
  }
 catch (error) 
{
    if (signal.aborted) 
{
      logger.warn(`[Context] ${url} gave no answer within ${ASK_TIMEOUT_MS} ms`)
    }
 else 
{
      const reason = error instanceof Error ? error.message : String(error)
      logger.warn(`[Context] ${url} failed: ${reason}`)
    }
    return undefined
  }
 finally 
{
    done()
  }
}

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_PLAUSIBLE_TOKENS
    ? value
    : undefined

const positiveAt = (record: Record<string, unknown> | undefined, keys: string[]): number | undefined => 
{
  if (!record) return undefined
  for (const key of keys) 
{
    const value = positive(record[key])
    if (value !== undefined) return value
  }
  for (const nested of Object.values(record)) 
{
    if (nested && typeof nested === "object" && !Array.isArray(nested)) 
{
      const value = positiveAt(nested as Record<string, unknown>, keys)
      if (value !== undefined) return value
    }
  }
  return undefined
}

const sized = (source: ConfirmedCapacity["source"], tokens: number | undefined): ConfirmedCapacity[] =>
  tokens === undefined ? [] : [{ source, tokens }]

type ReasoningEffort = NonNullable<ServerProbe["reasoningEfforts"]>[number]

const addReasoningEffort = (efforts: ReasoningEffort[], value: string) => 
{
  const normalized = value.trim().toLowerCase()
  const effort: ReasoningEffort | undefined =
    normalized === "none" || normalized === "off" ? "none"
      : normalized === "low" ? "low"
        : normalized === "medium" ? "medium"
          : normalized === "high" ? "high"
            : normalized === "xhigh" || normalized === "extra_high" || normalized === "extra high" ? "xhigh"
              : undefined
  if (effort && !efforts.includes(effort)) efforts.push(effort)
}

const reasoningEffortsOf = (value: unknown): ReasoningEffort[] => 
{
  const efforts: ReasoningEffort[] = []
  const visit = (entry: unknown) => 
{
    if (typeof entry === "string") 
{
      for (const match of entry.matchAll(/\b(none|off|low|medium|high|xhigh|extra[_ -]?high)\b/gi)) 
{
        addReasoningEffort(efforts, match[1])
      }
      return
    }
    if (Array.isArray(entry)) 
{
      entry.forEach(visit)
      return
    }
    if (!entry || typeof entry !== "object") return
    for (const [key, nested] of Object.entries(entry)) 
{
      const normalizedKey = key.toLowerCase()
      if (
        normalizedKey.includes("reasoning") ||
        normalizedKey.includes("reason") ||
        normalizedKey.includes("thinking") ||
        normalizedKey.includes("chat_template")
      ) visit(nested)
      else if (typeof nested === "object") visit(nested)
    }
  }
  visit(value)
  return efforts
}

/** `llama3` and `llama3:latest` are one model to Ollama. */
const sameOllamaModel = (a: string, b: string) => 
{
  const tagged = (name: string) => (name.includes(":") ? name : `${name}:latest`)
  return tagged(a) === tagged(b)
}

/**
 * Ollama: a loaded model reports the context it runs with. An unloaded one
 * is confirmed only by the `num_ctx` its Modelfile sets, which Ollama loads
 * it with unless a request says otherwise. The model's own maximum is
 * advertised only, since Ollama may load it with less.
 */
const fromOllama = async (provider: MoriartyProvider): Promise<ServerProbe> => 
{
  const origin = originOf(provider)
  const loaded = (await ask(provider, `${origin}/api/ps`)) as
    | { models?: { name?: string; model?: string; context_length?: unknown }[] }
    | undefined
  const running = loaded?.models?.find(
    (model) =>
      sameOllamaModel(model.name ?? "", provider.modelName) || sameOllamaModel(model.model ?? "", provider.modelName)
  )
  const shown = (await ask(provider, `${origin}/api/show`, { model: provider.modelName })) as
    | { parameters?: unknown; model_info?: Record<string, unknown> }
    | undefined
  const runtime = positive(running?.context_length)
  const set = typeof shown?.parameters === "string" ? /^\s*num_ctx\s+(\d+)/m.exec(shown.parameters) : null
  const modelfile = set ? positive(Number(set[1])) : undefined
  const maximum = Object.entries(shown?.model_info ?? {}).find(([key]) => key.endsWith(".context_length"))?.[1]
  return {
    confirmed: runtime ? sized("runtime", runtime) : sized("configured", modelfile),
    advertised: positive(maximum)
  }
}

/**
 * llama.cpp: `n_ctx` is the context one slot holds. A request runs in one
 * slot, so planning uses `n_ctx`. The server's whole context is `n_ctx` times
 * `total_slots`, because llama.cpp splits its context across slots; the slot
 * count is kept on the capacity but is not used for planning. A plain `/props`
 * answers for a single-model server whatever the model is called, so it is
 * asked first. Only a router-mode server that gives no size for it is asked
 * again naming the model, with `autoload=false` so that asking never loads
 * anything.
 */
const fromLlamaCpp = async (provider: MoriartyProvider): Promise<ServerProbe> => 
{
  const origin = originOf(provider)
  type Props = { default_generation_settings?: { n_ctx?: unknown }; total_slots?: unknown }
  let props = (await ask(provider, `${origin}/props`)) as Props | undefined
  if (!positive(props?.default_generation_settings?.n_ctx) && provider.modelName) 
{
    props = (await ask(provider, `${origin}/props?model=${encodeURIComponent(provider.modelName)}&autoload=false`)) as Props | undefined
  }
  return {
    confirmed: sized("runtime", positive(props?.default_generation_settings?.n_ctx)),
    slots: positive(props?.total_slots),
    ...(reasoningEffortsOf(props).length ? { reasoningEfforts: reasoningEffortsOf(props) } : {})
  }
}

/** LM Studio: the loaded context is confirmed; the model's own maximum is advertised only. */
const fromLmStudio = async (provider: MoriartyProvider): Promise<ServerProbe> => 
{
  const listing = (await ask(provider, `${originOf(provider)}/api/v0/models`)) as
    | { data?: { id?: string; loaded_context_length?: unknown; max_context_length?: unknown }[] }
    | undefined
  const model = listing?.data?.find((entry) => entry.id === provider.modelName)
  return {
    confirmed: sized("runtime", positive(model?.loaded_context_length)),
    advertised: positive(model?.max_context_length)
  }
}

/** A gateway lists each model's context when its admin set one. */
const fromListing = async (provider: MoriartyProvider): Promise<ServerProbe> => 
{
  try 
{
    const models = await providerRegistry.resolve(provider).models()
    const model = models.find((entry) => entry.id === provider.modelName)
    return { confirmed: sized("listing", positive(model?.contextWindow)) }
  }
 catch 
{
    return { confirmed: [] }
  }
}

/** Copilot exposes model limits through the SDK/LM model catalogue, without inference. */
async function fromCopilotListing(provider: MoriartyProvider): Promise<ServerProbe> 
{
  try 
{
    const models = await providerRegistry.resolve(provider).models()
    const model = models.find((entry) => entry.id === provider.modelName)
    if (!model) return { confirmed: [] }
    const prompt = positive(model.promptContextWindow)
    const total = positive(model.totalContextWindow)
    const output = positive(model.maxOutputTokens)
    return {
      confirmed: sized("listing", prompt ?? model.contextWindow),
      ...(total !== undefined ? { advertised: total, totalTokens: total } : {}),
      ...(prompt !== undefined ? { promptTokens: prompt } : {}),
      ...(output !== undefined ? { outputTokens: output } : {}),
      ...(model.supportedContextTiers?.length
        ? { supportedContextTiers: model.supportedContextTiers }
        : {})
    }
  }
 catch 
{
    return { confirmed: [] }
  }
}

/**
 * An OpenAI-compatible server's model list. Fields that state the context a
 * server loaded or serves are confirmed; fields that state a model's maximum
 * are advertised only. The standard list carries neither, and that is fine.
 */
const fromModelList = async (provider: MoriartyProvider): Promise<ServerProbe> => 
{
  const origin = originOf(provider)
  let props = (await ask(provider, `${origin}/props`)) as unknown
  let propsContext =
    positiveAt(props as Record<string, unknown> | undefined, ["n_ctx", "context_length", "context_window", "max_context_length"])
  if (propsContext === undefined && provider.modelName) 
{
    props = await ask(provider, `${origin}/props?model=${encodeURIComponent(provider.modelName)}&autoload=false`) as unknown
    propsContext =
      positiveAt(props as Record<string, unknown> | undefined, ["n_ctx", "context_length", "context_window", "max_context_length"])
  }
  const listing = (await ask(provider, `${origin}/v1/models`)) as
    | { data?: Record<string, unknown>[] }
    | undefined
  const model = listing?.data?.find((entry) => entry.id === provider.modelName)
  const loadedContext =
    positiveAt(model, ["loaded_context_length", "n_ctx"]) ??
    propsContext
  const configuredContext =
    positiveAt(model, ["max_model_len"])
  const advertised =
    positiveAt(model, ["context_length", "context_window", "max_context_length"])
  const reasoningEfforts = reasoningEffortsOf(props)
  return {
    confirmed: [
      ...sized("runtime", loadedContext),
      ...sized("configured", configuredContext)
    ],
    ...(advertised !== undefined ? { advertised } : {}),
    ...(reasoningEfforts.length ? { reasoningEfforts } : {})
  }
}

/** `undefined` for providers that are not asked at all (hosted APIs and anything unlisted). */
const probeOf = (provider: MoriartyProvider): Promise<ServerProbe | undefined> => 
{
  switch (provider.provider) 
{
    case API_PROVIDERS.Copilot:
      return fromCopilotListing(provider)
    case API_PROVIDERS.Ollama:
      return fromOllama(provider)
    case API_PROVIDERS.LMStudio:
      return fromLmStudio(provider)
    case API_PROVIDERS.MoriartyRemote:
      return fromListing(provider)
    default:
      if (provider.provider === API_PROVIDERS.LlamaCpp) 
{
        return fromLlamaCpp(provider)
      }
      if (isOpenAICompatibleProvider(provider.provider)) 
{
        return fromModelList(provider)
      }
      return Promise.resolve(undefined)
  }
}

/** What the server says, asked again only once the cached answer is stale. */
export const serverProbeOf = async (provider: MoriartyProvider): Promise<ServerProbe> => 
{
  const key = keyOf(provider)
  const cached = known.get(key)
  const age = cached ? clock() - cached.at : Infinity
  const keep = cached?.probe.confirmed.length ? KEEP_CONFIRMED_MS : KEEP_UNCONFIRMED_MS
  if (cached && age < keep) return cached.probe
  const answer = await probeOf(provider)
  const probe = answer ?? { confirmed: [] }
  if (answer && probe.confirmed.length === 0) 
{
    logger.warn(
      `[Context] ${originOf(provider)} gave no context size for ${provider.modelName}; planning on the fallback`
    )
  }
  known.set(key, { probe, at: clock() })
  return probe
}

/**
 * The `moriarty.chatContextWindow` setting: "Auto" (or unset) asks the server;
 * a positive whole number is the user's own figure. Anything else is invalid
 * and is treated as Auto by the caller, which reports it.
 */
export const parseContextSetting = (value: unknown): ContextSetting => 
{
  if (value === undefined || value === null) return { mode: "auto" }
  if (typeof value === "string" && (value.trim() === "" || value.trim().toLowerCase() === "auto")) 
{
    return { mode: "auto" }
  }
  const tokens =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\s*\d+\s*$/.test(value)
        ? Number(value)
        : Number.NaN
  if (positive(tokens)) return { mode: "override", tokens }
  return { mode: "invalid", value: String(value) }
}

/** The `moriarty.chatContextFallback` setting, or the default when it is not a positive whole number. */
export const resolveFallback = (value: unknown): number => positive(value) ?? FALLBACK_CONTEXT_TOKENS

/**
 * The capacity a request is planned for. A user's figure wins and stays named as the user's own assumption;
 * otherwise the smallest size a server confirmed, so the server's own limit is never exceeded. With nothing
 * confirmed, the fallback applies and says so. A user's figure is named as an assumption, never as a
 * server confirmation, and no wording here calls an estimate physical memory or cache occupancy.
 */
export const resolveCapacity = (
  probe: ServerProbe,
  setting: ContextSetting,
  fallback: number
): ContextCapacity => 
{
  const considered = [...probe.confirmed].sort((a, b) => a.tokens - b.tokens)
  const smallest = considered[0]
  const detail = {
    considered,
    ...(probe.advertised === undefined ? {} : { advertised: probe.advertised }),
    ...(probe.slots === undefined ? {} : { slots: probe.slots }),
    ...(probe.totalTokens === undefined ? {} : { totalTokens: probe.totalTokens }),
    ...(probe.promptTokens === undefined ? {} : { promptTokens: probe.promptTokens }),
    ...(probe.outputTokens === undefined ? {} : { outputTokens: probe.outputTokens })
  }
  if (setting.mode === "override") 
{
    // A user's figure is planning on an assumption, not a server confirmation, so it is named as the user's own.
    const above = smallest && setting.tokens > smallest.tokens
      ? `moriarty.chatContextWindow is ${setting.tokens}, but the server confirmed ${smallest.tokens}; the server may cut requests above that.`
      : undefined
    const below = setting.tokens < SUPPORTED_CONTEXT_TOKENS
      ? `${setting.tokens} tokens is below the ${SUPPORTED_CONTEXT_TOKENS}-token minimum for agent work; results will be trimmed to fit.`
      : undefined
    return {
      ...detail,
      tokens: setting.tokens,
      source: "override",
      confirmed: false,
      assumed: true,
      basis: "user-setting",
      warning: above ?? below
    }
  }
  if (smallest) 
{
    return {
      ...detail,
      tokens: smallest.tokens,
      source: smallest.source,
      confirmed: true,
      assumed: false,
      basis: "server-confirmed",
      warning:
        smallest.tokens < SUPPORTED_CONTEXT_TOKENS
          ? `The server confirmed ${smallest.tokens} tokens, below the ${SUPPORTED_CONTEXT_TOKENS}-token minimum for agent work; results will be trimmed to fit.`
          : undefined
    }
  }
  const invalid = setting.mode === "invalid" ? ` moriarty.chatContextWindow "${setting.value}" is not a token count.` : ""
  return {
    ...detail,
    tokens: fallback,
    source: "fallback",
    confirmed: false,
    assumed: true,
    basis: "assumed-default",
    warning: `No server confirmed this model's context; planning for ${fallback} tokens.${invalid} Set moriarty.chatContextWindow to the model's context to be exact.`
  }
}

/** The capacity for `provider`, asking its server if the answer is not cached. */
export const contextCapacityOf = async (provider: MoriartyProvider, options: ContextOptions): Promise<ContextCapacity> =>
  resolveCapacity(await serverProbeOf(provider), parseContextSetting(options.setting), resolveFallback(options.fallback))

/** The capacity from the last answer for `provider`, without asking: for showing next to a reply. */
export const knownContextCapacity = (provider: MoriartyProvider, options: ContextOptions): ContextCapacity | undefined => 
{
  const cached = known.get(keyOf(provider))
  return cached
    ? resolveCapacity(cached.probe, parseContextSetting(options.setting), resolveFallback(options.fallback))
    : undefined
}

export const knownServerProbeOf = (provider: MoriartyProvider): ServerProbe | undefined =>
  known.get(keyOf(provider))?.probe

/** Records provider-reported SDK usage limits without issuing an inference request. */
export const rememberContextProbe = (
  provider: MoriartyProvider,
  probe: ServerProbe
): void => 
{
  known.set(keyOf(provider), { probe, at: clock() })
}

/** Forget one provider's cached probe so recovery can redetect its live context capacity. */
export const forgetContextWindow = (provider: MoriartyProvider): void => 
{
  known.delete(keyOf(provider))
}

/** For configuration changes and tests: forget every answer. */
export const forgetContextWindows = () => known.clear()

/** For tests: read time from `now` instead of the system clock. */
export const setContextClock = (now: () => number) => 
{
  clock = now
}
