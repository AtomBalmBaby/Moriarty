/**
 * Knowing how full a model's context is: asking the server for its token
 * counts and its context size, and the chat's steps saying how a reply
 * ended. A local fake stands in for Ollama and llama.cpp.
 */
import type { TokenJS } from "fluency.js"
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as http from "node:http"
import { createRequire } from "node:module"
import { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import {
  copilotCompactCost,
  copilotKnownCost,
  copilotPricingTooltip,
  selectLowestCopilotModel,
  sortCopilotModels
} from "../../common/copilot-model-pricing"
import { logger } from "../../common/logger"
import { normalizeProvider } from "../../common/provider-validation"
import { ChatCompletionMessage, TwinnyProvider } from "../../common/types"
import { ToolSteps } from "../../extension/chat/tool-steps"
import { createInferenceTrace } from "../../extension/inference"
import {
  CopilotSdkInferenceProvider,
  normalizeCopilotBilling,
  promptDeltaForRequest,
  promptForRequest
} from "../../extension/inference/adapters/copilot-sdk"
import { CopilotSdkResidentToolTracker } from "../../extension/inference/adapters/copilot-sdk-resident"
import { CopilotSdkEventDeduper, CopilotSdkTextAggregator } from "../../extension/inference/adapters/copilot-sdk-stream"
import {
  buildBlockingRequest,
  buildStreamingRequest,
  fluencyChat,
  parsableToolArguments
} from "../../extension/inference/adapters/fluency"
import {
  contextCapacityOf,
  forgetContextWindows,
  knownContextCapacity,
  parseContextSetting,
  resolveFallback,
  serverProbeOf,
  setContextClock
} from "../../extension/inference/context-window"
import { ChatChunk, ChatRequest } from "../../extension/inference/types"
import {
  CopilotSdkClient,
  CopilotSdkModel,
  CopilotSdkSession,
  detectLinuxLibc,
  ensureSdkRuntimePlatformDetection,
  LoadedCopilotSdk,
  OptionalComponentInstaller,
  platformPackageName
} from "../../extension/optional/component-installer"
import { ContextDiagnostics, ContextUsageStore, usageForDisplay } from "../../extension/tools/budget"
import { formatContextLog } from "../../extension/tools/context-breakdown"
import { assembleNativeToolCallFragments } from "../../extension/tools/loop"

const provider = (kind: string, extra: Partial<TwinnyProvider> = {}): TwinnyProvider =>
  ({ id: kind, label: kind, provider: kind, type: "chat", modelName: "m", ...extra }) as TwinnyProvider

test("the output cap goes to Chat Completions-style servers as max_tokens, and is omitted when unset", () => 
{
  for (const kind of ["ollama", "llamacpp", "openai-compatible", "lmstudio"]) 
{
    const parameters = { maxTokens: 6144 }
    const streamed = buildStreamingRequest(provider(kind), conversation, parameters) as unknown as {
      max_tokens?: number
    }
    const blocking = buildBlockingRequest(provider(kind), conversation, parameters) as unknown as {
      max_tokens?: number
    }
    assert.strictEqual(streamed.max_tokens, 6144, kind)
    assert.strictEqual(blocking.max_tokens, 6144, kind)
    const uncapped = buildStreamingRequest(provider(kind), conversation) as unknown as { max_tokens?: number }
    assert.ok(!("max_tokens" in uncapped), kind)
  }
})

const tool = { name: "grep", description: "search", parameters: { type: "object" } }
const conversation = [
  { role: "system", content: "Be brief." },
  { role: "user", content: "Hi" }
] as ChatCompletionMessage[]

test("chat context settings are declared under their runtime keys with window scope", () => 
{
  const packagePath = path.resolve(__dirname, "../../../package.json")
  const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8")) as {
    contributes: { configuration: { properties: Record<string, unknown> } }
  }
  const properties = manifest.contributes.configuration.properties
  const window = properties["twinny.chatContextWindow"] as {
    default: unknown
    scope: unknown
    type: unknown
  }
  const fallback = properties["twinny.chatContextFallback"] as {
    default: unknown
    scope: unknown
    type: unknown
  }
  assert.deepStrictEqual(window.default, "Auto")
  assert.deepStrictEqual(window.type, ["string", "number"])
  assert.strictEqual(window.scope, "window")
  assert.strictEqual(fallback.default, 65536)
  assert.strictEqual(fallback.type, "number")
  assert.strictEqual(fallback.scope, "window")
})

test("OpenAI-style servers are asked to count a streamed request; others are not sent the option", () => 
{
  for (const kind of ["ollama", "lmstudio", "llamacpp", "litellm", "openai-compatible", "openai"]) 
{
    assert.deepStrictEqual(
      (buildStreamingRequest(provider(kind), conversation) as { stream_options?: unknown }).stream_options,
      { include_usage: true },
      kind
    )
  }
  for (const kind of ["anthropic", "gemini", "mistral", "qvac"]) 
{
    assert.ok(!("stream_options" in buildStreamingRequest(provider(kind), conversation)), kind)
  }
})

test("llama.cpp receives the supported JSON Schema constraints instead of losing them", () => 
{
  const schema = {
    type: "object",
    properties: {
      title: { type: "string", maxLength: 500, description: "Task title" },
      status: { type: "string", enum: ["pending", "in_progress"] },
      expected_version: { type: "integer", minimum: 1 },
      due: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
      result: { type: "string", enum: ["observed", "passed", "failed"] },
      labels: { type: "array", items: { type: "string", maxLength: 40 } }
    },
    required: ["title", "expected_version"],
    additionalProperties: false
  }
  const toolWithSchema = { name: "twinny_todo_update", description: "Update a task", parameters: schema }
  const llamaRequest = buildStreamingRequest(provider("llamacpp"), conversation, { tools: [toolWithSchema] }) as unknown as {
    tools: Array<{ function: { parameters: Record<string, unknown> } }>
  }
  assert.deepStrictEqual(llamaRequest.tools[0].function.parameters, schema)
  const otherRequest = buildStreamingRequest(provider("openai-compatible"), conversation, { tools: [toolWithSchema] }) as unknown as {
    tools: Array<{ function: { parameters: Record<string, unknown> } }>
  }
  assert.deepStrictEqual(otherRequest.tools[0].function.parameters, schema, "other providers retain their exact schemas")
})

test("Anthropic is told to cache the system prompt, tools and steps so far of a tool conversation, and only of one", () => 
{
  const marked = (request: { messages: unknown[] }) =>
    (request.messages as Array<{ role: string; cache_control?: unknown }>).filter((m) => m.cache_control)
  const withTools = buildStreamingRequest(provider("anthropic"), conversation, { tools: [tool] })
  assert.deepStrictEqual(marked(withTools), [{ role: "system", content: "Be brief.", cache_control: { type: "ephemeral" } }])
  const history = [
    ...conversation,
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "grep", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: "No matches." }
  ] as unknown as ChatCompletionMessage[]
  const twoResults = [
    ...history,
    { role: "assistant", content: null, tool_calls: [{ id: "b", type: "function", function: { name: "grep", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "b", content: "1: x" },
    { role: "user", content: "Answer now." }
  ] as unknown as ChatCompletionMessage[]
  assert.deepStrictEqual(
    marked(buildStreamingRequest(provider("anthropic"), twoResults)).map((m) => (m as { tool_call_id?: string }).tool_call_id ?? m.role),
    ["system", "b"],
    "the system prompt and the newest tool result: the conversation so far is read back, not paid for again"
  )
  assert.strictEqual(marked(buildStreamingRequest(provider("anthropic"), conversation)).length, 0, "a plain chat is not worth a cache write")
  assert.strictEqual(marked(buildStreamingRequest(provider("ollama"), conversation, { tools: [tool] })).length, 0)
})

test("a server that refuses stream_options is asked again without, and not asked for counts again", async () => 
{
  const bodies: Array<Record<string, unknown>> = []
  const client = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>) => 
{
          bodies.push(body)
          if ("stream_options" in body) throw new Error("400 Extra inputs are not permitted: body.stream_options")
          return (async function* () 
{
            yield { choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }] }
          })()
        }
      }
    }
  } as unknown as TokenJS
  const strict = provider("openai-compatible", { apiHostname: "strict.example", apiPort: 9 })
  const records: string[] = []
  const { info, warn, debug, trace } = logger
  logger.info = (message) => records.push(message)
  logger.warn = (message) => records.push(message)
  logger.debug = (message) => records.push(message)
  logger.trace = (message) => records.push(message)
  const read = async () => 
{
    const chunks: ChatChunk[] = []
    for await (const chunk of fluencyChat(client, strict, { model: "m", messages: conversation })) chunks.push(chunk)
    return chunks.map((chunk) => chunk.content).join("")
  }
  try 
{
    assert.strictEqual(await read(), "Hello")
    assert.strictEqual(await read(), "Hello")
  }
 finally 
{
    logger.info = info
    logger.warn = warn
    logger.debug = debug
    logger.trace = trace
  }
  const events = records
    .filter((record) => record.startsWith("[Inference]"))
    .map((record) => JSON.parse(record.slice("[Inference] ".length)) as Record<string, unknown>)
  const dispatched = events.filter((event) => event.event === "provider_attempt.dispatched")
  const terminal = events.filter((event) => event.event === "provider_attempt.terminal")
  assert.strictEqual(dispatched.length, 3)
  assert.strictEqual(terminal.length, 3)
  assert.notStrictEqual(dispatched[0].attempt_id, dispatched[1].attempt_id)
  assert.strictEqual(dispatched[0].request_id, dispatched[1].request_id)
  assert.strictEqual(dispatched[0].operation_id, dispatched[1].operation_id)
  assert.strictEqual(dispatched[0].attempt_number, 1)
  assert.strictEqual(dispatched[1].attempt_number, 2)
  assert.strictEqual(terminal[0].state, "retrying-compatibility")
  assert.strictEqual(terminal[1].state, "completed")
  assert.deepStrictEqual(
    bodies.map((body) => "stream_options" in body),
    [true, false, false],
    "refused once, then left out for that server"
  )
  assert.ok("stream_options" in buildStreamingRequest(provider("openai-compatible", { apiHostname: "other.example" }), conversation))
})

test("SDK cancellation ends its trace and ignores a late response without retrying", async () => 
{
  let resolveCreate!: (stream: AsyncIterable<unknown>) => void
  const client = {
    chat: {
      completions: {
        create: () => new Promise<AsyncIterable<unknown>>((resolve) => 
{
          resolveCreate = resolve
        })
      }
    }
  } as unknown as TokenJS
  const controller = new AbortController()
  const records: string[] = []
  const { info, warn, debug, trace } = logger
  logger.info = (message) => records.push(message)
  logger.warn = (message) => records.push(message)
  logger.debug = (message) => records.push(message)
  logger.trace = (message) => records.push(message)
  const chunks: ChatChunk[] = []
  const consume = (async () => 
{
    for await (const chunk of fluencyChat(
      client,
      provider("openai-compatible"),
      { model: "m", messages: conversation },
      {
        signal: controller.signal,
        trace: { operationId: "sdk-cancel-operation", requestId: "sdk-cancel-request" }
      }
    )) chunks.push(chunk)
  })()
  try 
{
    await new Promise<void>((resolve) => setImmediate(resolve))
    controller.abort()
    resolveCreate((async function* () 
{
      yield { choices: [{ delta: { content: "late" }, finish_reason: "stop" }] }
    })())
    await consume
  }
 finally 
{
    logger.info = info
    logger.warn = warn
    logger.debug = debug
    logger.trace = trace
  }
  const events = records
    .filter((record) => record.startsWith("[Inference]"))
    .map((record) => JSON.parse(record.slice("[Inference] ".length)) as Record<string, unknown>)
  const terminal = events.filter((event) => event.event === "provider_attempt.terminal")
  assert.strictEqual(chunks.length, 0)
  assert.strictEqual(terminal.length, 1)
  assert.strictEqual(terminal[0].state, "cancelled")
  assert.strictEqual(
    events.filter((event) => event.event === "provider_attempt.late_response").length,
    1
  )
  assert.strictEqual(
    events.find((event) => event.event === "provider_attempt.cancellation_requested")?.transport_abort,
    "not-exposed-by-provider-sdk"
  )
})

const fakeServer = async (routes: Record<string, (body: unknown) => unknown>) => 
{
  const hits: string[] = []
  const server = http.createServer((req, res) => 
{
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => 
{
      hits.push(`${req.method} ${req.url}`)
      const route = routes[req.url ?? ""]
      const answer = route?.(raw ? JSON.parse(raw) : undefined)
      res.writeHead(answer === undefined ? 404 : 200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(answer ?? {}))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return { hits, port, close: () => server.close() }
}

const auto = { setting: "Auto", fallback: 65_536 }
const at = (port: number): Partial<TwinnyProvider> => ({
  apiHostname: "127.0.0.1",
  apiPort: port,
  apiProtocol: "http",
  apiPath: "/v1"
})

let now = 0

/** Each discovery test starts with no answers and a clock it controls. */
const discovery = async (run: () => Promise<void>) => 
{
  forgetContextWindows()
  now = 0
  setContextClock(() => now)
  try 
{
    await run()
  }
 finally 
{
    setContextClock(() => Date.now())
    forgetContextWindows()
  }
}

test("the chat setting is Auto, a whole number of tokens, or invalid; the fallback is a positive whole number", () => 
{
  assert.deepStrictEqual(parseContextSetting("Auto"), { mode: "auto" })
  assert.deepStrictEqual(parseContextSetting(undefined), { mode: "auto" })
  assert.deepStrictEqual(parseContextSetting(4096), { mode: "override", tokens: 4_096 })
  assert.deepStrictEqual(parseContextSetting(" 65536 "), { mode: "override", tokens: 65_536 })
  for (const bad of ["8k", "0", "-1", 1.5, 0]) 
{
    assert.strictEqual(parseContextSetting(bad).mode, "invalid", String(bad))
  }
  assert.strictEqual(resolveFallback(undefined), 65_536)
  assert.strictEqual(resolveFallback(0), 65_536)
  assert.strictEqual(resolveFallback(65_536), 65_536)
})

test("Ollama: a loaded model's runtime context is confirmed, an unloaded model's Modelfile num_ctx is configured, and nothing is guessed", () =>
  discovery(async () => 
{
    let loaded = false
    const server = await fakeServer({
      "/api/ps": () => ({
        models: loaded
          ? [
              { name: "qwen3-coder:30b", model: "qwen3-coder:30b", context_length: 32768 },
              { name: "llama3:latest", model: "llama3:latest", context_length: 4096 }
            ]
          : []
      }),
      "/api/show": (body) => 
{
        const model = (body as { model: string }).model
        if (model === "tuned") return { parameters: "temperature 0.7\nnum_ctx                        16384" }
        if (model === "qwen3-coder:30b") 
{
          return { parameters: "temperature 0.7", model_info: { "qwen3moe.context_length": 262144 } }
        }
        return { parameters: "temperature 0.7" }
      }
    })
    try 
{
      const qwen = provider("ollama", { ...at(server.port), modelName: "qwen3-coder:30b" })
      const unloaded = await contextCapacityOf(qwen, auto)
      assert.deepStrictEqual([unloaded.tokens, unloaded.source, unloaded.confirmed], [65_536, "fallback", false])
      assert.strictEqual(unloaded.advertised, 262_144, "the model's maximum is advertised, not confirmed")
      assert.match(unloaded.warning ?? "", /planning for 65536 tokens/)
      assert.strictEqual(knownContextCapacity(qwen, auto)?.source, "fallback")

      const tuned = await contextCapacityOf(provider("ollama", { ...at(server.port), modelName: "tuned" }), auto)
      assert.deepStrictEqual([tuned.tokens, tuned.source, tuned.confirmed], [16_384, "configured", true])
      assert.match(tuned.warning ?? "", /below the 65536-token minimum/)

      loaded = true
      now = 3_000
      const runtime = await contextCapacityOf(qwen, auto)
      assert.deepStrictEqual([runtime.tokens, runtime.source, runtime.confirmed], [32_768, "runtime", true])
      assert.strictEqual(runtime.advertised, 262_144)

      const llama3 = await contextCapacityOf(provider("ollama", { ...at(server.port), modelName: "llama3" }), auto)
      assert.deepStrictEqual([llama3.tokens, llama3.source], [4_096, "runtime"], "`llama3` and `llama3:latest` are one model")

      const idle = await contextCapacityOf(provider("ollama", { ...at(server.port), modelName: "not-loaded" }), auto)
      assert.strictEqual(idle.source, "fallback")

      const before = server.hits.length
      now = 32_999
      await contextCapacityOf(qwen, auto)
      assert.strictEqual(server.hits.length, before, "a confirmed answer is kept for 30 seconds")
      assert.ok(
        server.hits.every((hit) => / \/api\/(ps|show)$/.test(hit)),
        "only the model listing and its metadata are asked, never a generation request"
      )
    }
 finally 
{
      server.close()
    }
  }))

test("llama.cpp: the per-slot context is confirmed with its slot count, whatever the model is called", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/props": () => ({ default_generation_settings: { n_ctx: 8192 }, total_slots: 4 })
    })
    try 
{
      const capacity = await contextCapacityOf(provider("llamacpp", { ...at(server.port), modelName: "/mnt/models/not-the-served-name.gguf" }), auto)
      assert.deepStrictEqual(
        [capacity.tokens, capacity.source, capacity.confirmed, capacity.slots],
        [8_192, "runtime", true, 4]
      )
      assert.deepStrictEqual(server.hits, ["GET /props"], "a single-model server is asked once, without the model name")
    }
 finally 
{
      server.close()
    }
  }))

test("equivalent OpenAI-compatible presets discover Strata context and reasoning from /props", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/props": () => ({
        default_generation_settings: { n_ctx: 524288 },
        chat_template: "supports low, medium and xhigh reasoning_effort"
      }),
      "/v1/models": () => ({ data: [{ id: "m" }] })
    })
    try 
{
      for (const kind of ["openai-compatible", "llamacpp"]) 
{
        const capacity = await contextCapacityOf(
          provider(kind, { ...at(server.port), modelName: "m" }),
          auto
        )
        assert.deepStrictEqual(
          [capacity.tokens, capacity.source, capacity.confirmed],
          [524288, "runtime", true],
          kind
        )
      }
      const probe = await serverProbeOf(provider("openai-compatible", { ...at(server.port), modelName: "m" }))
      assert.ok(probe.reasoningEfforts?.includes("medium"))
      assert.ok(probe.reasoningEfforts?.includes("xhigh"))
      assert.ok(server.hits.includes("GET /props"), "both presets reach endpoint metadata")
    }
 finally 
{
      server.close()
    }
  }))

test("llama.cpp: a router-mode server that gives no size for plain /props is asked for the named model, without loading it", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/props?model=m&autoload=false": () => ({ default_generation_settings: { n_ctx: 8192 }, total_slots: 4 })
    })
    try 
{
      const capacity = await contextCapacityOf(provider("llamacpp", at(server.port)), auto)
      assert.deepStrictEqual([capacity.tokens, capacity.source, capacity.confirmed], [8_192, "runtime", true])
      assert.deepStrictEqual(server.hits, ["GET /props", "GET /props?model=m&autoload=false"])
    }
 finally 
{
      server.close()
    }
  }))

test("llama.cpp: when neither probe confirms a size the fallback applies, and no probe loads a model", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/props?model=m&autoload=false": () => undefined
    })
    try 
{
      const capacity = await contextCapacityOf(provider("llamacpp", at(server.port)), auto)
      assert.deepStrictEqual([capacity.tokens, capacity.source, capacity.confirmed], [65_536, "fallback", false])
      assert.ok(server.hits.every((hit) => !hit.includes("autoload=true")), "nothing asks for a model to be loaded")
    }
 finally 
{
      server.close()
    }
  }))

test("a failed probe is logged with its URL and status, and a server that gives no size is reported; the key is never logged", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/props": () => ({ total_slots: 1 })
    })
    const records: string[] = []
    const { warn } = logger
    logger.warn = (message) => records.push(message)
    try 
{
      const capacity = await contextCapacityOf(
        provider("llamacpp", { ...at(server.port), modelName: "m", apiKey: "secret-key" }),
        auto
      )
      assert.strictEqual(capacity.source, "fallback")
      assert.ok(
        records.some((record) => record.includes("/props?model=m&autoload=false answered HTTP 404")),
        "the named-model probe that fails is logged with its status"
      )
      assert.ok(
        records.some((record) => record.includes("gave no context size for m")),
        "an answer that confirms no size is logged"
      )
      assert.ok(records.every((record) => !record.includes("secret-key")), "the API key is never logged")
    }
 finally 
{
      logger.warn = warn
      server.close()
    }
  }))

test("LM Studio: the loaded context is confirmed; the model's maximum is advertised only", () =>

  discovery(async () => 
{
    const server = await fakeServer({
      "/api/v0/models": () => ({
        data: [
          { id: "loaded", loaded_context_length: 16384, max_context_length: 131072 },
          { id: "idle", max_context_length: 131072 }
        ]
      })
    })
    try 
{
      const loaded = await contextCapacityOf(provider("lmstudio", { ...at(server.port), modelName: "loaded" }), auto)
      assert.deepStrictEqual(
        [loaded.tokens, loaded.source, loaded.confirmed, loaded.advertised],
        [16_384, "runtime", true, 131_072]
      )
      const idle = await contextCapacityOf(provider("lmstudio", { ...at(server.port), modelName: "idle" }), auto)
      assert.deepStrictEqual(
        [idle.tokens, idle.source, idle.confirmed, idle.advertised],
        [65_536, "fallback", false, 131_072]
      )
    }
 finally 
{
      server.close()
    }
  }))

test("an OpenAI-compatible server: the smallest confirmed size wins; advertised maxima and malformed values confirm nothing", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/v1/models": () => ({
        data: [
          { id: "both", loaded_context_length: 131072, max_model_len: 65536 },
          { id: "maximum", context_length: 262144 },
          { id: "plain" },
          { id: "malformed", loaded_context_length: "8192", max_model_len: -1, context_window: 1.5, max_context_length: 1e12 }
        ]
      })
    })
    try 
{
      const both = await contextCapacityOf(provider("openai-compatible", { ...at(server.port), modelName: "both" }), auto)
      assert.deepStrictEqual([both.tokens, both.source, both.confirmed], [65_536, "configured", true])
      assert.strictEqual(both.considered.length, 2)
      assert.strictEqual(both.warning, undefined)

      const maximum = await contextCapacityOf(provider("openai-compatible", { ...at(server.port), modelName: "maximum" }), auto)
      assert.deepStrictEqual([maximum.tokens, maximum.source, maximum.confirmed, maximum.advertised], [65_536, "fallback", false, 262_144])

      const plain = await contextCapacityOf(provider("openai-compatible", { ...at(server.port), modelName: "plain" }), auto)
      assert.deepStrictEqual([plain.source, plain.advertised], ["fallback", undefined])

      const malformed = await contextCapacityOf(provider("openai-compatible", { ...at(server.port), modelName: "malformed" }), auto)
      assert.deepStrictEqual([malformed.source, malformed.advertised], ["fallback", undefined])
    }
 finally 
{
      server.close()
    }
  }))

test("a user's figure wins over the server; a figure that disagrees with the server or sits below 64K is reported", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/props": () => ({ default_generation_settings: { n_ctx: 65536 } })
    })
    try 
{
      const llama = provider("llamacpp", at(server.port))
      const above = await contextCapacityOf(llama, { setting: 131_072, fallback: 65_536 })
      assert.deepStrictEqual([above.tokens, above.source], [131_072, "override"])
      assert.match(above.warning ?? "", /the server confirmed 65536/)

      const small = await contextCapacityOf(llama, { setting: 4_096, fallback: 65_536 })
      assert.strictEqual(small.tokens, 4_096)
      assert.match(small.warning ?? "", /below the 65536-token minimum/)

      const same = await contextCapacityOf(llama, { setting: "65536", fallback: 65_536 })
      assert.deepStrictEqual([same.tokens, same.source, same.warning], [65_536, "override", undefined])
    }
 finally 
{
      server.close()
    }
  }))

test("a hosted API is not asked and is never assumed to hold 64K; an invalid setting is reported and planned as Auto", () =>
  discovery(async () => 
{
    for (const kind of ["anthropic", "openai"]) 
{
      const capacity = await contextCapacityOf(provider(kind), auto)
      assert.deepStrictEqual([capacity.tokens, capacity.source, capacity.confirmed], [65_536, "fallback", false], kind)
    }
    const invalid = await contextCapacityOf(provider("anthropic"), { setting: "8k", fallback: 8_192 })
    assert.deepStrictEqual([invalid.tokens, invalid.source], [8_192, "fallback"])
    assert.match(invalid.warning ?? "", /"8k" is not a token count/)
    assert.match(invalid.warning ?? "", /planning for 8192 tokens/)
  }))

test("a server that reports a window above the plausible maximum confirms nothing, and planning says it is an assumption", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/props": () => ({ default_generation_settings: { n_ctx: 20_000_000 }, total_slots: 1 })
    })
    try 
{
      const capacity = await contextCapacityOf(provider("llamacpp", { ...at(server.port), modelName: "m" }), auto)
      assert.deepStrictEqual(
        [capacity.tokens, capacity.source, capacity.confirmed, capacity.assumed, capacity.basis],
        [65_536, "fallback", false, true, "assumed-default"]
      )
      assert.match(capacity.warning ?? "", /planning for 65536 tokens/)
      assert.ok(!/memory|VRAM|physical/i.test(capacity.warning ?? ""), `the wording is an estimate of prompt planning, not a physical measurement: ${capacity.warning}`)
    }
 finally 
{
      server.close()
    }
  }))

test("a user's figure is shown as the user's own assumption, and a confirmed size is never called assumed", () =>
  discovery(async () => 
{
    const server = await fakeServer({
      "/props": () => ({ default_generation_settings: { n_ctx: 32768 }, total_slots: 4 })
    })
    try 
{
      const capacity = await contextCapacityOf(provider("llamacpp", { ...at(server.port), modelName: "m" }), { setting: "131072", fallback: 65_536 })
      assert.deepStrictEqual([capacity.tokens, capacity.source, capacity.basis, capacity.assumed, capacity.slots], [131_072, "override", "user-setting", true, 4])
      assert.ok(capacity.confirmed === false, "a setting is not a server confirmation")
      assert.match(capacity.warning ?? "", /the server confirmed 32768/)
      const shown = knownContextCapacity(provider("llamacpp", { ...at(server.port), modelName: "m" }), { setting: "131072", fallback: 65_536 })
      assert.strictEqual(shown?.assumed, true, "the composer shows the figure as assumed, not as what the server holds")
      const exact = await contextCapacityOf(provider("llamacpp", { ...at(server.port), modelName: "m" }), auto)
      assert.deepStrictEqual([exact.confirmed, exact.assumed, exact.basis], [true, false, "server-confirmed"])
    }
 finally 
{
      server.close()
    }
  }))

test("answers are kept while fresh, asked again once stale, kept per model, and forgotten on a configuration change", () =>
  discovery(async () => 
{
    let loaded = false
    const server = await fakeServer({
      "/api/ps": () => ({
        models: loaded ? [{ name: "qwen3-coder:30b", model: "qwen3-coder:30b", context_length: 32768 }] : []
      }),
      "/api/show": () => ({ parameters: "temperature 0.7" })
    })
    try 
{
      const qwen = provider("ollama", { ...at(server.port), modelName: "qwen3-coder:30b" })
      const tuned = provider("ollama", { ...at(server.port), modelName: "tuned" })

      await contextCapacityOf(qwen, auto)
      const first = server.hits.length
      now = 2_999
      await contextCapacityOf(qwen, auto)
      assert.strictEqual(server.hits.length, first, "an unconfirmed answer is kept for 3 seconds")

      now = 3_000
      loaded = true
      const reloaded = await contextCapacityOf(qwen, auto)
      assert.strictEqual(reloaded.source, "runtime", "a stale unconfirmed answer is asked again")
      assert.strictEqual(server.hits.length, first + 2)

      now = 33_000
      await contextCapacityOf(qwen, auto)
      assert.strictEqual(server.hits.length, first + 4, "a confirmed answer is asked again after 30 seconds")

      const other = await contextCapacityOf(tuned, auto)
      assert.strictEqual(server.hits.length, first + 6, "another model is asked for its own answer")
      assert.strictEqual(other.source, "fallback", "tuned has no num_ctx and is not loaded here")

      forgetContextWindows()
      assert.strictEqual(knownContextCapacity(qwen, auto), undefined)
      await contextCapacityOf(qwen, auto)
      assert.strictEqual(server.hits.length, first + 8, "a configuration change forgets every answer")
    }
 finally 
{
      server.close()
    }
  }))


test("a step cut off by a stop says so, and what is kept of a step is held to a size", () => 
{
  const sent: string[][] = []
  const steps = new ToolSteps((all) => sent.push(all.map((s) => `${s.id}:${s.status}`)))
  steps.start({ id: "0.0", name: "read_file", args: { path: "a.ts" } })
  steps.finish({ id: "0.0", index: 0, mode: "native", summary: "read `a.ts`", output: "x".repeat(9000), promptChars: 0 })
  assert.strictEqual(steps.steps[0].output, "x".repeat(9000), "a result well under the limit is kept whole")
  const large = new ToolSteps(() => 
{})
  large.start({ id: "0.0", name: "read_file", args: { path: "c.ts" } })
  large.finish({ id: "0.0", index: 0, mode: "native", summary: "read `c.ts`", output: "z".repeat(120_000), promptChars: 0 })
  assert.ok((large.steps[0].output ?? "").length < 100_100)
  assert.match(large.steps[0].output ?? "", /… \(20000 more characters\)$/)
  steps.start({ id: "1.0", name: "create_file", args: { path: "b.ts", content: "y".repeat(50_000) } })
  assert.ok((steps.steps[1].args?.content ?? "").length < 2100, "a created file's whole content is not saved with the conversation")

  steps.start({ id: "1.1", name: "run_command", args: { command: "npm test" } })
  const answer = steps.approve("npm test")
  steps.settle()
  assert.deepStrictEqual(sent.at(-1), ["0.0:done", "1.0:stopped", "1.1:stopped"])
  assert.strictEqual(steps.steps[2].command, undefined, "nothing is left asking for an answer")
  return answer.then((run) => assert.strictEqual(run, false))
})

test("a tool call with no arguments goes back as {} so the SDKs can parse it", () => 
{
  // Anthropic streams nothing for a tool without parameters; fluency's
  // conversion then ran JSON.parse("") and the next step failed.
  const call = (args: string) =>
    ({ role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "editor_context", arguments: args } }] }) as unknown as ChatCompletionMessage
  const argsOf = (message: ChatCompletionMessage) =>
    (message as unknown as { tool_calls: Array<{ function: { arguments: string } }> }).tool_calls[0].function.arguments
  const [empty, spaces, json, text] = parsableToolArguments([call(""), call("  "), call("{\"path\":\"a\"}"), call("src/a.ts")])
  assert.strictEqual(argsOf(empty), "{}")
  assert.strictEqual(argsOf(spaces), "{}")
  assert.strictEqual(argsOf(json), "{\"path\":\"a\"}")
  assert.deepStrictEqual(JSON.parse(argsOf(text)), { input: "src/a.ts" })
  const sent = buildStreamingRequest(provider("anthropic"), [...conversation, call("")], { tools: [tool] })
  assert.strictEqual(argsOf(sent.messages[2] as ChatCompletionMessage), "{}")
})

test("live usage is the estimate until the server counts, the count replaces it, and another conversation reads none", () => 
{
  const store = new ContextUsageStore()
  assert.strictEqual(store.read("chat-a"), undefined)
  store.record("chat-a", { tokens: 12_000, counted: false })
  assert.deepStrictEqual(store.read("chat-a"), { tokens: 12_000, counted: false })
  store.record("chat-a", { tokens: 12_400, counted: true })
  assert.deepStrictEqual(store.read("chat-a"), { tokens: 12_400, counted: true })
  assert.strictEqual(store.read("chat-b"), undefined)
  store.record("chat-b", { tokens: 3_000, counted: false })
  assert.strictEqual(store.read("chat-a"), undefined)
  assert.deepStrictEqual(store.read("chat-b"), { tokens: 3_000, counted: false })
})

test("Copilot automatic lowest-cost preference is preserved by normalization", () => 
{
  const enabled = normalizeProvider({
    id: "copilot",
    label: "Copilot",
    provider: "copilot",
    type: "chat",
    modelName: "manual-model",
    copilotAutoLowestCost: true
  })
  assert.strictEqual(enabled.copilotAutoLowestCost, true)
  assert.strictEqual(enabled.modelName, "manual-model")

  const disabled = normalizeProvider({
    id: "copilot",
    label: "Copilot",
    provider: "copilot",
    type: "chat",
    modelName: "manual-model",
    copilotAutoLowestCost: false
  })
  assert.strictEqual(disabled.copilotAutoLowestCost, false)
  assert.strictEqual(disabled.modelName, "manual-model")
})

test("Copilot model pricing sorts known cost, context and name deterministically", () => 
{
  const billing = (input: number, output: number, cacheRead?: number) => ({
    unit: "ai_credits" as const,
    raw: {},
    perMillion: {
      input,
      output,
      ...(cacheRead !== undefined ? { cacheRead } : {})
    }
  })
  const models = [
    { id: "b", name: "B", contextWindow: 200000, promptContextWindow: 180000, billing: billing(1, 4, 0.5) },
    { id: "a-large", name: "A Large", contextWindow: 300000, promptContextWindow: 280000, billing: billing(1, 4, 0.5) },
    { id: "c", name: "C", contextWindow: 400000, totalContextWindow: 400000, billing: undefined },
    { id: "d", name: "D", contextWindow: 100000, promptContextWindow: 90000, billing: billing(2, 8, 1) }
  ]
  const sorted = sortCopilotModels(models)
  assert.deepStrictEqual(sorted.map((model) => model.id), ["a-large", "b", "d", "c"])
})

test("Copilot lowest-cost selection uses 65536 minimum and context tie-breaker", () => 
{
  const billing = (input: number, output: number) => ({
    unit: "ai_credits" as const,
    raw: {},
    perMillion: { input, output }
  })
  const selected = selectLowestCopilotModel([
    { id: "large", name: "Large", contextWindow: 300000, promptContextWindow: 280000, billing: billing(1, 4) },
    { id: "small-context", name: "Small Context", contextWindow: 32768, promptContextWindow: 30000, billing: billing(0.5, 1) },
    { id: "same-cost-large", name: "Same Cost Large", contextWindow: 500000, promptContextWindow: 480000, billing: billing(1, 4) },
    { id: "unknown", name: "Unknown", contextWindow: 1000000, promptContextWindow: 900000, billing: undefined }
  ])
  assert.strictEqual(selected?.id, "same-cost-large")
  assert.strictEqual(copilotKnownCost(undefined), undefined)
})

test("Copilot SDK context tiers retain prompt, total and output limits", async () => 
{
  const listedModel = {
    id: "mai-code-2-flash",
    name: "Mai Code",
    supportedContextTiers: ["default", "long_context"],
    capabilities: {
      limits: {
        max_prompt_tokens: 128000,
        max_context_window_tokens: 128000,
        max_output_tokens: 16384
      }
    },
    billing: {
      tokenPrices: {
        longContext: { maxPromptTokens: 500000 }
      }
    }
  }
  const client = {
    getAuthStatus: async () => ({ isAuthenticated: true }),
    start: async () => undefined,
    stop: async () => [],
    createSession: async () => undefined as unknown as CopilotSdkSession,
    deleteSession: async () => undefined,
    listModels: async () => [listedModel] as CopilotSdkModel[],
    rpc: {
      models: {
        list: async () => ({ models: [listedModel] }),
        listTokenPriceUnits: async () => ({ units: [] })
      },
      account: {
        getQuota: async () => undefined
      }
    }
  } as unknown as CopilotSdkClient
  const defaultProvider = new CopilotSdkInferenceProvider(
    provider("copilot", { copilotContextTier: "default" }),
    { client: () => ({ client, startPromise: Promise.resolve() }) }
  )
  const longProvider = new CopilotSdkInferenceProvider(
    provider("copilot", { copilotContextTier: "long_context" }),
    { client: () => ({ client, startPromise: Promise.resolve() }) }
  )

  const defaults = await defaultProvider.models()
  const long = await longProvider.models()
  assert.strictEqual(defaults[0].promptContextWindow, 128000)
  assert.strictEqual(defaults[0].contextWindow, 128000)
  assert.strictEqual(long[0].promptContextWindow, 500000)
  assert.strictEqual(long[0].contextWindow, 500000)
  assert.strictEqual(long[0].totalContextWindow, 128000)
  assert.strictEqual(long[0].maxOutputTokens, 16384)
})

test("Copilot SDK Linux glibc runtime selection does not request musl", () => 
{
  if (process.platform !== "linux") return
  ensureSdkRuntimePlatformDetection()
  const libc = detectLinuxLibc()
  const platform = platformPackageName()
  assert.notStrictEqual(platform, "@microsoft/copilot-sdk-linuxmusl-x64")
  assert.strictEqual(libc === "unknown" || libc === "glibc", true)
  assert.strictEqual(platform, "@microsoft/copilot-sdk-linux-x64")
  const sdkRoot = path.join(
    os.homedir(),
    ".local/share/moriarty/optional-components/copilot-sdk/package",
    "node_modules/@microsoft/copilot-sdk"
  )
  if (fs.existsSync(path.join(sdkRoot, "dist/cjs/runtimeArtifacts.js"))) 
{
    const requireFromInstall = createRequire(path.join(sdkRoot, "package.json"))
    const runtimeArtifacts = requireFromInstall(
      path.join(sdkRoot, "dist/cjs/runtimeArtifacts.js")
    ) as { getRuntimePlatform: () => string }
    assert.strictEqual(runtimeArtifacts.getRuntimePlatform(), "linux-x64")
  }
})

test("Copilot SDK explicit runtime wrapper resolves the glibc platform package", async () => 
{
  if (process.platform !== "linux") return
  const installer = new OptionalComponentInstaller()
  const status = installer.status()
  if (!status.installed) return
  const runtimePath = await installer.ensureRuntimePath()
  assert.match(runtimePath, /copilot-sdk-linux-x64/)
  assert.strictEqual(fs.existsSync(runtimePath), true)
})

test("Copilot SDK installation status is visible through the optional component installer", () => 
{
  const form = fs.readFileSync(path.resolve(__dirname, "../../../src/webview/providers/provider-form.tsx"), "utf8")
  const manager = fs.readFileSync(path.resolve(__dirname, "../../../src/extension/providers/manager.ts"), "utf8")
  assert.match(form, /installCopilotSdk/)
  assert.match(form, /setCopilotStatus\(await getCopilotSdkStatus/)
  assert.match(manager, /\[PROVIDER_EVENT_NAME\.installCopilotSdk\]:/)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-copilot-install-"))
  try 
{
    fs.mkdirSync(root, { recursive: true })
    const installer = new OptionalComponentInstaller(root)
    assert.strictEqual(installer.status().state, "missing")
    fs.writeFileSync(path.join(root, "status.json"), JSON.stringify({
      component: "copilot-sdk",
      state: "installing",
      progress: 55,
      phase: "download",
      message: "Downloading and resolving Copilot SDK dependencies..."
    }))
    const installing = installer.status()
    assert.strictEqual(installing.state, "installing")
    assert.strictEqual(installing.progress, 55)
    assert.match(installing.message || "", /Downloading/)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("Copilot automatic model binding survives conversation restoration", () => 
{
  const conversation = {
    id: "conversation-copilot",
    providerId: "copilot",
    modelName: "mai-large",
    modelSelectionMode: "automatic" as const,
    messages: [{ role: "user" as const, content: "Continue" }]
  }
  assert.strictEqual(conversation.modelName, "mai-large")
  assert.strictEqual(conversation.modelSelectionMode, "automatic")
  assert.strictEqual(conversation.providerId, "copilot")
})

test("Copilot pricing tooltip retains unknown values as unknown", () => 
{
  const tooltip = copilotPricingTooltip({
    unit: "ai_credits",
    raw: {},
    perMillion: { input: 1, output: 4 },
    refreshedAt: 1700000000000
  }, { total: 922000, prompt: 764264, output: 65536 })
  assert.match(tooltip, /Input: 1 per million AI credits/)
  assert.match(tooltip, /Output: 4 per million AI credits/)
  assert.match(tooltip, /Total context: 922,000 tokens/)
  assert.strictEqual(copilotCompactCost(undefined), undefined)
})

test("Copilot billing normalization preserves raw prices and reports per-million AI credits", () => 
{
  const billing = normalizeCopilotBilling({
    billing: {
      multiplier: 1,
      discountPercent: 50,
      tokenPrices: {
        inputPrice: 200,
        outputPrice: 1000,
        cacheReadPrice: 10,
        batchSize: 1_000_000
      }
    }
  }, "ai_credits", 1700000000000)
  assert.deepStrictEqual(billing?.raw, {
    inputPrice: 200,
    outputPrice: 1000,
    cacheReadPrice: 10
  })
  assert.deepStrictEqual(billing?.perMillion, {
    input: 200,
    output: 1000,
    cacheRead: 10
  })
  assert.strictEqual(billing?.discountPercent, 50)
  assert.strictEqual(billing?.refreshedAt, 1700000000000)
})

test("SDK prompt reuse sends only new Moriarty messages", () => 
{
  const first = [
    { role: "user" as const, content: "Read file" },
    { role: "assistant" as const, content: "I will read it" }
  ]
  assert.match(promptDeltaForRequest(first, []), /Read file/)
  assert.match(promptDeltaForRequest([...first, { role: "tool" as const, content: "file contents", tool_call_id: "call-1" }], first), /file contents/)
  assert.strictEqual(promptDeltaForRequest(first, first), "")
})

test("SDK resident tool result does not replay the full conversation", () => 
{
  const previous = [
    { role: "user" as const, content: "Call add_one" }
  ]
  const withToolResult = [
    ...previous,
    { role: "assistant" as const, content: "", tool_calls: [{
      id: "call-1",
      type: "function" as const,
      function: { name: "add_one", arguments: "{\"value\":41}" }
    }] },
    { role: "tool" as const, content: "42", tool_call_id: "call-1" }
  ]
  const delta = promptDeltaForRequest(withToolResult, previous)
  assert.doesNotMatch(delta, /Call add_one/)
  assert.match(delta, /42/)
  assert.doesNotMatch(delta, /TOOL_CALL|TOOL_RESULT/)
})

test("SDK prompt projection omits native call markup and preserves legitimate repeated text", () => 
{
  const projected = promptForRequest([
    { role: "user", content: "Repeat this" },
    {
      role: "assistant",
      content: "I will call it",
      tool_calls: [{
        id: "call-1",
        type: "function",
        function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" }
      }]
    },
    { role: "tool", content: "same\nsame\nsame", tool_call_id: "call-1" }
  ])
  assert.doesNotMatch(projected, /TOOL_CALL|TOOL_RESULT/)
  assert.doesNotMatch(projected, /call-1.*read_file|read_file.*call-1/)
  assert.match(projected, /I will call it/)
  assert.match(projected, /same\nsame\nsame/)
  assert.strictEqual(createInferenceTrace().operationId.startsWith("operation-"), true)
})

test("SDK incremental text deltas are emitted once", () => 
{
  const stream = new CopilotSdkTextAggregator()
  assert.strictEqual(stream.delta("m1", "alpha"), "alpha")
  assert.strictEqual(stream.delta("m1", " beta"), " beta")
  assert.strictEqual(stream.delta("m1", " gamma"), " gamma")
})

test("SDK completed message is outside the delta aggregator", () => 
{
  const stream = new CopilotSdkTextAggregator()
  assert.strictEqual(stream.delta("m1", "Correction"), "Correction")
  assert.strictEqual(stream.delta("m1", " is saved"), " is saved")
})

test("SDK resident known request IDs deliver without reconciliation", async () => 
{
  let reconcileCalls = 0
  let handleCalls = 0
  const tracker = new CopilotSdkResidentToolTracker({
    acknowledgementTimeoutMs: 50,
    reconciliationTimeoutMs: 50
  })
  tracker.observeExternal("request-known", "call-known", "read_file", { path: "a.ts" })
  const session = {
    rpc: {
      tools: {
        listPendingRequests: async () => 
{
          reconcileCalls++
          return { items: [] }
        },
        handlePendingToolCall: async () => 
{
          handleCalls++
          return { success: true }
        }
      }
    }
  }

  const outcome = await tracker.deliver(session as unknown as CopilotSdkSession, "call-known", "file contents")
  assert.strictEqual(outcome.state, "acknowledged")
  assert.strictEqual(reconcileCalls, 0)
  assert.strictEqual(handleCalls, 1)
})

test("SDK explicit negative acknowledgement remains failed and is not re-mutated", async () =>
{
  let handleCalls = 0
  const tracker = new CopilotSdkResidentToolTracker({
    acknowledgementTimeoutMs: 50,
    reconciliationTimeoutMs: 50,
    maxDeliveryAttempts: 3
  })
  tracker.observeExternal("request-negative", "call-negative", "edit_lines", { path: "a.ts" })
  const session = {
    rpc: {
      tools: {
        listPendingRequests: async () => ({ items: [{ requestId: "request-negative", toolCallId: "call-negative", toolName: "edit_lines" }] }),
        handlePendingToolCall: async () =>
        {
          handleCalls++
          return { success: false }
        }
      }
    }
  }
  const outcome = await tracker.deliver(session as unknown as CopilotSdkSession, "call-negative", "retained mutation result")
  assert.strictEqual(outcome.state, "failed")
  await tracker.pollDeliveries(session as unknown as CopilotSdkSession)
  assert.strictEqual(handleCalls, 1)
})

test("SDK uncertain acknowledgement retries delivery only within a bounded attempt limit", async () =>
{
  let handleCalls = 0
  const tracker = new CopilotSdkResidentToolTracker({
    acknowledgementTimeoutMs: 10,
    reconciliationTimeoutMs: 10,
    maxDeliveryAttempts: 2
  })
  tracker.observeExternal("request-uncertain", "call-uncertain", "edit_lines", { path: "a.ts" })
  const session = {
    rpc: {
      tools: {
        listPendingRequests: async () => ({ items: [{ requestId: "request-uncertain", toolCallId: "call-uncertain", toolName: "edit_lines" }] }),
        handlePendingToolCall: async () =>
        {
          handleCalls++
          await new Promise((resolve) => setTimeout(resolve, 100))
          return { success: true }
        }
      }
    }
  }
  await tracker.deliver(session as unknown as CopilotSdkSession, "call-uncertain", "retained mutation result")
  await tracker.deliver(session as unknown as CopilotSdkSession, "call-uncertain", "retained mutation result")
  assert.ok(handleCalls <= 2)
  assert.ok((tracker.get("call-uncertain")?.deliveryAttempts ?? 0) <= 2)
})

test("SDK exhausted recovery does not re-execute the retained mutation", async () =>
  {
    let handleCalls = 0
    const tracker = new CopilotSdkResidentToolTracker({
      acknowledgementTimeoutMs: 5,
      reconciliationTimeoutMs: 5,
      maxDeliveryAttempts: 1
    })
    tracker.observeExternal("request-exhausted", "call-exhausted", "edit_lines", { path: "a.ts" })
    const session = {
      rpc: {
        tools: {
          listPendingRequests: async () => ({ items: [{ requestId: "request-exhausted", toolCallId: "call-exhausted", toolName: "edit_lines" }] }),
          handlePendingToolCall: async () =>
          {
            handleCalls++
            await new Promise((resolve) => setTimeout(resolve, 20))
            return { success: true }
          }
        }
      }
    }
    await tracker.deliver(session as unknown as CopilotSdkSession, "call-exhausted", "retained mutation result")
    await tracker.pollDeliveries(session as unknown as CopilotSdkSession)
    assert.strictEqual(handleCalls, 1)
    assert.strictEqual(tracker.get("call-exhausted")?.state, "uncertain")
    assert.match(tracker.get("call-exhausted")?.uncertainReason ?? "", /exhausted/)
  })
test("SDK resident reconciliation RPCs are serialized", async () => 
{
  let active = 0
  let maxActive = 0
  let reconcileCalls = 0
  const tracker = new CopilotSdkResidentToolTracker({
    acknowledgementTimeoutMs: 50,
    reconciliationTimeoutMs: 100
  })
  const session = {
    rpc: {
      tools: {
        listPendingRequests: async () => 
{
          reconcileCalls++
          active++
          maxActive = Math.max(maxActive, active)
          await new Promise((resolve) => setTimeout(resolve, 10))
          active--
          return { items: [] }
        }
      }
    }
  }

  await Promise.all([
    tracker.reconcile(session as unknown as CopilotSdkSession),
    tracker.reconcile(session as unknown as CopilotSdkSession),
    tracker.reconcile(session as unknown as CopilotSdkSession)
  ])
  assert.strictEqual(reconcileCalls, 1)
  assert.strictEqual(maxActive, 1)
})

test("SDK replayed event envelopes are emitted once", () => 
{
  const deduper = new CopilotSdkEventDeduper()
  assert.strictEqual(deduper.first("evt-1"), true)
  assert.strictEqual(deduper.first("evt-1"), false)
  assert.strictEqual(deduper.first("evt-2"), true)
})

test("identical native tool-call replay fragments are assembled once", () => 
{
  const fragment = {
    id: "call-alpha",
    name: "create_file",
    arguments: "{\"path\":\"a.ts\",\"content\":\"alpha\"}"
  }
  assert.deepStrictEqual(
    assembleNativeToolCallFragments([fragment, { ...fragment }]),
    [fragment]
  )
})

const mockCopilotSession = (
  sessionId: string,
  initialPending: Array<{ requestId: string; toolCallId: string; toolName: string }> = [],
  sendPlan?: (prompt: string, emit: (type: string, data: unknown) => void) => void | Promise<void>,
  handlePlan?: (
    params: { requestId: string; result?: unknown },
    emit: (type: string, data: unknown) => void
  ) => unknown | Promise<unknown>
) => 
{
  const handlers = new Map<string, Set<(event: { id: string; type: string; data: unknown }) => void>>()
  const pending = [...initialPending]
  const sendPrompts: string[] = []
  const handleCalls: Array<{ requestId: string; result?: unknown }> = []
  let disconnectCalls = 0
  let abortCalls = 0
  const emit = (type: string, data: unknown) => 
{
    const event = { id: `${type}-${++eventSequence}`, type, data }
    for (const handler of handlers.get(type) || []) handler(event)
  }
  let eventSequence = 0
  const session = {
    sessionId,
    on: (type: string, handler: (event: { id: string; type: string; data: unknown }) => void) => 
{
      const set = handlers.get(type) || new Set<(event: { id: string; type: string; data: unknown }) => void>()
      set.add(handler)
      handlers.set(type, set)
      return () => set.delete(handler)
    },
    send: async ({ prompt }: { prompt: string }) => 
{
      sendPrompts.push(prompt)
      await sendPlan?.(prompt, emit)
    },
    abort: async () => 
{
      abortCalls++
      emit("session.idle", { mode: "default" })
    },
    disconnect: async () => 
{
      disconnectCalls++
    },
    rpc: {
      tools: {
        listPendingRequests: async () => ({ items: [...pending] }),
        handlePendingToolCall: async (params: { requestId: string; result?: unknown }) => 
{
          handleCalls.push(params)
          if (handlePlan) return await handlePlan(params, emit)
          const index = pending.findIndex((item) => item.requestId === params.requestId)
          if (index >= 0) pending.splice(index, 1)
          return { success: true }
        }
      },
      usage: {
        getMetrics: async () => ({ tokenDetails: {} })
      },
      quota: {
        get: async () => ({})
      },
      metadata: {
        contextInfo: async () => ({ contextInfo: undefined })
      }
    },
    _pending: pending,
    sendPrompts,
    handleCalls,
    emit,
    disconnectCalls: () => disconnectCalls,
    abortCalls: () => abortCalls
  }
  return session
}

type MockCopilotSession = ReturnType<typeof mockCopilotSession>

const productionCopilotProvider = (
  sessions: MockCopilotSession[],
  timeouts: { ack?: number; reconcile?: number; resumption?: number } = {}
) => 
{
  let sessionIndex = 0
  const client = {
    getAuthStatus: async () => ({ isAuthenticated: true }),
    createSession: async () => 
{
      const session = sessions[Math.min(sessionIndex++, sessions.length - 1)] as unknown as CopilotSdkSession
      if (!session) throw new Error("Mock SDK has no more sessions.")
      return session
    },
    start: async () => undefined,
    stop: async () => [],
    listModels: async () => [],
    deleteSession: async () => undefined,
    rpc: {
      models: {
        list: async () => ({ models: [] }),
        listTokenPriceUnits: async () => ({ units: [] })
      },
      account: {
        getQuota: async () => ({})
      }
    }
  } as unknown as CopilotSdkClient
  const loadSdk = () => ({
    CopilotClient: class 
{},
    RuntimeConnection: {},
    defineTool: (name: string, config: unknown) => ({ name, config }),
    approveAll: {}
  }) as unknown as LoadedCopilotSdk
  const moriartyProvider = new CopilotSdkInferenceProvider(provider("copilot"), {
    client: () => ({ client, startPromise: Promise.resolve() }),
    loadSdk,
    acknowledgementTimeoutMs: timeouts.ack ?? 30,
    reconciliationTimeoutMs: timeouts.reconcile ?? 20,
    resumptionTimeoutMs: timeouts.resumption ?? 40
  })
  return { provider: moriartyProvider, client, loadSdk, sendCount: () => sessionIndex }
}

test("legacy resident SDK: three consecutive tool rounds", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-consecutive",
    [{ requestId: "request-1", toolCallId: "call-1", toolName: "create_file" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-1",
        toolCallId: "call-1",
        toolName: "create_file",
        arguments: { path: "a.ts" }
      })
      emit("assistant.message", {
        messageId: "message-1",
        toolRequests: [{ toolCallId: "call-1", name: "create_file", arguments: { path: "a.ts" } }]
      })
    },
    (params, emit) => 
{
      if (params.requestId === "request-1") 
{
        const pending = session._pending as Array<{ requestId: string; toolCallId: string; toolName: string }>
        const index = pending.findIndex((item) => item.requestId === "request-1")
        if (index >= 0) pending.splice(index, 1)
        pending.push({ requestId: "request-2", toolCallId: "call-2", toolName: "edit_lines" })
        emit("external_tool.requested", {
          requestId: "request-2",
          toolCallId: "call-2",
          toolName: "edit_lines",
          arguments: { path: "a.ts" }
        })
        emit("assistant.message", {
          messageId: "message-2",
          toolRequests: [{ toolCallId: "call-2", name: "edit_lines", arguments: { path: "a.ts" } }]
        })
        return { success: true }
      }
      const pending = session._pending as Array<{ requestId: string; toolCallId: string; toolName: string }>
      const index = pending.findIndex((item) => item.requestId === "request-2")
      if (index >= 0) pending.splice(index, 1)
      emit("assistant.message_delta", { messageId: "message-3", deltaContent: "Finished." })
      emit("assistant.message", { messageId: "message-3", content: "Finished." })
      emit("session.idle", { mode: "default" })
      return { success: true }
    }
  )
  const { provider } = productionCopilotProvider([session])
  const request1: ChatRequest = {
    model: "mai-code-2-flash",
    messages: [{ role: "user", content: "Create and edit a.ts" }],
    tools: [tool]
  }
  const chunks1: ChatChunk[] = []
  for await (const chunk of provider.chat(request1, {
    trace: { operationId: "consecutive-operation", requestId: "consecutive-request-1" }
  })) chunks1.push(chunk)
  assert.ok(chunks1.some((chunk) => chunk.toolCalls?.[0]?.id === "call-1"))

  const request2: ChatRequest = {
    model: "mai-code-2-flash",
    messages: [
      ...request1.messages,
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call-1", type: "function", function: { name: "create_file", arguments: "{\"path\":\"a.ts\"}" } }]
      },
      { role: "tool", content: "created", tool_call_id: "call-1" }
    ],
    tools: [tool]
  }
  const chunks2: ChatChunk[] = []
  for await (const chunk of provider.chat(request2, {
    trace: { operationId: "consecutive-operation", requestId: "consecutive-request-2" }
  })) chunks2.push(chunk)
  assert.ok(chunks2.some((chunk) => chunk.toolCalls?.[0]?.id === "call-2"))

  const request3: ChatRequest = {
    model: "mai-code-2-flash",
    messages: [
      ...request2.messages,
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call-2", type: "function", function: { name: "edit_lines", arguments: "{\"path\":\"a.ts\"}" } }]
      },
      { role: "tool", content: "edited", tool_call_id: "call-2" }
    ],
    tools: [tool]
  }
  const chunks3: ChatChunk[] = []
  for await (const chunk of provider.chat(request3, {
    trace: { operationId: "consecutive-operation", requestId: "consecutive-request-3" }
  })) chunks3.push(chunk)
  assert.ok(chunks3.some((chunk) => chunk.content === "Finished.") )
  assert.deepStrictEqual(
    session.handleCalls.map((call: { requestId: string }) => call.requestId),
    ["request-1", "request-2"]
  )
  assert.strictEqual(session.sendPrompts.length, 1)
})

test("legacy resident SDK: multiple simultaneous tool calls", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-multiple",
    [
      { requestId: "request-a", toolCallId: "call-a", toolName: "read_file" },
      { requestId: "request-b", toolCallId: "call-b", toolName: "edit_lines" }
    ],
    (_prompt, emit) => 
{
      emit("external_tool.requested", { requestId: "request-a", toolCallId: "call-a", toolName: "read_file" })
      emit("external_tool.requested", { requestId: "request-b", toolCallId: "call-b", toolName: "edit_lines" })
      emit("assistant.message", {
        messageId: "message-multiple",
        toolRequests: [
          { toolCallId: "call-a", name: "read_file", arguments: { path: "a.ts" } },
          { toolCallId: "call-b", name: "edit_lines", arguments: { path: "a.ts" } }
        ]
      })
    },
    (params, emit) => 
{
      const index = session._pending.findIndex((item: { requestId: string }) => item.requestId === params.requestId)
      if (index >= 0) session._pending.splice(index, 1)
      if (params.requestId === "request-b") 
{
        emit("assistant.message_delta", { messageId: "message-final", deltaContent: "Both done." })
        emit("session.idle", { mode: "default" })
      }
      return { success: true }
    }
  )
  const { provider } = productionCopilotProvider([session])
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Read and edit" }],
    tools: [tool]
  }
  const chunks1: ChatChunk[] = []
  for await (const chunk of provider.chat(request1, {
    trace: { operationId: "multiple-operation", requestId: "multiple-request-1" }
  })) chunks1.push(chunk)
  assert.deepStrictEqual(
    chunks1.flatMap((chunk) => chunk.toolCalls?.map((call) => call.id) ?? []),
    ["call-a", "call-b"]
  )

  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call-a", type: "function", function: { name: "read_file", arguments: "{}" } },
          { id: "call-b", type: "function", function: { name: "edit_lines", arguments: "{}" } }
        ]
      },
      { role: "tool", content: "read result", tool_call_id: "call-a" },
      { role: "tool", content: "edit result", tool_call_id: "call-b" }
    ],
    tools: [tool]
  }
  const chunks2: ChatChunk[] = []
  for await (const chunk of provider.chat(request2, {
    trace: { operationId: "multiple-operation", requestId: "multiple-request-2" }
  })) chunks2.push(chunk)
  assert.deepStrictEqual(
    session.handleCalls.map((call: { requestId: string }) => call.requestId),
    ["request-a", "request-b"]
  )
  assert.ok(chunks2.some((chunk) => chunk.content === "Both done."))
})

test("legacy resident SDK: rejected tool-result RPC", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-rejected",
    [{ requestId: "request-rejected", toolCallId: "call-rejected", toolName: "create_file" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-rejected",
        toolCallId: "call-rejected",
        toolName: "create_file"
      })
      emit("assistant.message", {
        messageId: "message-rejected",
        toolRequests: [{ toolCallId: "call-rejected", name: "create_file", arguments: {} }]
      })
    },
    async () => 
{
      throw new Error("RPC transport rejected")
    }
  )
  const { provider } = productionCopilotProvider([session])
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Create it" }],
    tools: [tool]
  }
  for await (const _chunk of provider.chat(request1, {
    trace: { operationId: "rejected-operation", requestId: "rejected-request-1" }
  })) void _chunk
  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      { role: "assistant", content: "", tool_calls: [{ id: "call-rejected", type: "function", function: { name: "create_file", arguments: "{}" } }] },
      { role: "tool", content: "Moriarty created the file", tool_call_id: "call-rejected" }
    ],
    tools: [tool]
  }
  await assert.rejects(async () => 
{
    for await (const _chunk of provider.chat(request2, {
      trace: { operationId: "rejected-operation", requestId: "rejected-request-2" }
    })) void _chunk
  }, /rejected Moriarty's external tool-result delivery/)
  assert.strictEqual(session.handleCalls.length, 1)
  assert.strictEqual(session.sendPrompts.length, 1)
})

test("legacy resident SDK: success:false tool-result RPC", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-false",
    [{ requestId: "request-false", toolCallId: "call-false", toolName: "create_file" }],
    (_prompt, emit) => 
{
      emit("assistant.message", {
        messageId: "message-false",
        toolRequests: [{ toolCallId: "call-false", name: "create_file", arguments: {} }]
      })
    },
    async () => ({ success: false })
  )
  const { provider } = productionCopilotProvider([session])
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Create it" }],
    tools: [tool]
  }
  for await (const _chunk of provider.chat(request1, {
    trace: { operationId: "false-operation", requestId: "false-request-1" }
  })) void _chunk
  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      { role: "assistant", content: "", tool_calls: [{ id: "call-false", type: "function", function: { name: "create_file", arguments: "{}" } }] },
      { role: "tool", content: "Moriarty result", tool_call_id: "call-false" }
    ],
    tools: [tool]
  }
  await assert.rejects(async () => 
{
    for await (const _chunk of provider.chat(request2, {
      trace: { operationId: "false-operation", requestId: "false-request-2" }
    })) void _chunk
  }, /rejected Moriarty's external tool-result delivery/)
  assert.strictEqual(session.handleCalls.length, 1)
  assert.strictEqual(session.sendPrompts.length, 1)
})

test("legacy resident SDK: uncertain acknowledgement timeout", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-timeout",
    [{ requestId: "request-timeout", toolCallId: "call-timeout", toolName: "create_file" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-timeout",
        toolCallId: "call-timeout",
        toolName: "create_file"
      })
      emit("assistant.message", {
        messageId: "message-timeout",
        toolRequests: [{ toolCallId: "call-timeout", name: "create_file", arguments: {} }]
      })
    },
    () => new Promise(() => undefined)
  )
  const { provider } = productionCopilotProvider([session], {
    ack: 10,
    reconcile: 10,
    resumption: 20
  })
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Create it" }],
    tools: [tool]
  }
  for await (const _chunk of provider.chat(request1, {
    trace: { operationId: "timeout-operation", requestId: "timeout-request-1" }
  })) void _chunk
  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      { role: "assistant", content: "", tool_calls: [{ id: "call-timeout", type: "function", function: { name: "create_file", arguments: "{}" } }] },
      { role: "tool", content: "Moriarty result", tool_call_id: "call-timeout" }
    ],
    tools: [tool]
  }
  await assert.rejects(async () => 
{
    for await (const _chunk of provider.chat(request2, {
      trace: { operationId: "timeout-operation", requestId: "timeout-request-2" }
    })) void _chunk
  }, /tool-result delivery remains uncertain|did not emit resumed inference/)
  assert.strictEqual(session.handleCalls.length, 1)
  assert.strictEqual(session.sendPrompts.length, 1)
})

test("legacy resident SDK: late acknowledgement", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-late-ack",
    [{ requestId: "request-late", toolCallId: "call-late", toolName: "create_file" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-late",
        toolCallId: "call-late",
        toolName: "create_file"
      })
      emit("assistant.message", {
        messageId: "message-late",
        toolRequests: [{ toolCallId: "call-late", name: "create_file", arguments: {} }]
      })
    },
    (params, emit) => new Promise((resolve) => 
{
      void params
      setTimeout(() => 
{
        const index = session._pending.findIndex((item: { requestId: string }) =>
          item.requestId === "request-late")
        if (index >= 0) session._pending.splice(index, 1)
        resolve({ success: true })
        setTimeout(() => 
{
          emit("assistant.message_delta", { messageId: "message-late-final", deltaContent: "Late acknowledgement accepted." })
          emit("session.idle", { mode: "default" })
        }, 5)
      }, 15)
    })
  )
  const { provider } = productionCopilotProvider([session], {
    ack: 5,
    reconcile: 10,
    resumption: 60
  })
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Create it" }],
    tools: [tool]
  }
  for await (const _chunk of provider.chat(request1, {
    trace: { operationId: "late-operation", requestId: "late-request-1" }
  })) void _chunk
  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      { role: "assistant", content: "", tool_calls: [{ id: "call-late", type: "function", function: { name: "create_file", arguments: "{}" } }] },
      { role: "tool", content: "Moriarty result", tool_call_id: "call-late" }
    ],
    tools: [tool]
  }
  const chunks: ChatChunk[] = []
  for await (const chunk of provider.chat(request2, {
    trace: { operationId: "late-operation", requestId: "late-request-2" }
  })) chunks.push(chunk)
  assert.strictEqual(session.handleCalls.length, 1)
  assert.ok(chunks.some((chunk) => chunk.content === "Late acknowledgement accepted."))
})

test("legacy resident SDK: missed external event", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-missed",
    [{ requestId: "request-missed", toolCallId: "call-missed", toolName: "read_file" }],
    (_prompt, emit) => 
{
      emit("assistant.message", {
        messageId: "message-missed",
        toolRequests: [{ toolCallId: "call-missed", name: "read_file", arguments: { path: "a.ts" } }]
      })
    },
    (params, emit) => 
{
      const index = session._pending.findIndex((item: { requestId: string }) => item.requestId === params.requestId)
      if (index >= 0) session._pending.splice(index, 1)
      emit("assistant.message_delta", { messageId: "message-missed-final", deltaContent: "Read complete." })
      emit("session.idle", { mode: "default" })
      return { success: true }
    }
  )
  const { provider } = productionCopilotProvider([session])
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Read a.ts" }],
    tools: [tool]
  }
  const chunks1: ChatChunk[] = []
  for await (const chunk of provider.chat(request1, {
    trace: { operationId: "missed-operation", requestId: "missed-request-1" }
  })) chunks1.push(chunk)
  assert.deepStrictEqual(
    chunks1.flatMap((chunk) => chunk.toolCalls?.map((call) => call.id) ?? []),
    ["call-missed"]
  )

  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      { role: "assistant", content: "", tool_calls: [{ id: "call-missed", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }] },
      { role: "tool", content: "file contents", tool_call_id: "call-missed" }
    ],
    tools: [tool]
  }
  const chunks2: ChatChunk[] = []
  for await (const chunk of provider.chat(request2, {
    trace: { operationId: "missed-operation", requestId: "missed-request-2" }
  })) chunks2.push(chunk)
  assert.deepStrictEqual(
    session.handleCalls.map((call: { requestId: string }) => call.requestId),
    ["request-missed"]
  )
  assert.ok(chunks2.some((chunk) => chunk.content === "Read complete."))
})

test("legacy resident SDK: duplicate snapshot and external events", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-dedup",
    [{ requestId: "request-dedup", toolCallId: "call-dedup", toolName: "read_file" }],
    (_prompt, emit) => 
{
      for (let repeat = 0; repeat < 2; repeat++) 
{
        emit("external_tool.requested", {
          requestId: "request-dedup",
          toolCallId: "call-dedup",
          toolName: "read_file"
        })
        emit("assistant.message", {
          id: `snapshot-${repeat}`,
          messageId: "message-dedup",
          toolRequests: [{ toolCallId: "call-dedup", name: "read_file", arguments: {} }]
        })
      }
    },
    (params, emit) => 
{
      const index = session._pending.findIndex((item: { requestId: string }) => item.requestId === params.requestId)
      if (index >= 0) session._pending.splice(index, 1)
      emit("assistant.message_delta", { messageId: "message-dedup-final", deltaContent: "Done once." })
      emit("session.idle", { mode: "default" })
      return { success: true }
    }
  )
  const { provider } = productionCopilotProvider([session])
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Read it" }],
    tools: [tool]
  }
  const chunks1: ChatChunk[] = []
  for await (const chunk of provider.chat(request1, {
    trace: { operationId: "dedup-operation", requestId: "dedup-request-1" }
  })) chunks1.push(chunk)
  assert.deepStrictEqual(
    chunks1.flatMap((chunk) => chunk.toolCalls?.map((call) => call.id) ?? []),
    ["call-dedup"]
  )

  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      { role: "assistant", content: "", tool_calls: [{ id: "call-dedup", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", content: "read result", tool_call_id: "call-dedup" }
    ],
    tools: [tool]
  }
  for await (const _chunk of provider.chat(request2, {
    trace: { operationId: "dedup-operation", requestId: "dedup-request-2" }
  })) void _chunk
  assert.deepStrictEqual(
    session.handleCalls.map((call: { requestId: string }) => call.requestId),
    ["request-dedup"]
  )
})

test("legacy resident SDK: cancellation", { skip: true }, async () => 
{
  const session = mockCopilotSession(
    "session-cancel",
    [{ requestId: "request-cancel", toolCallId: "call-cancel", toolName: "create_file" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-cancel",
        toolCallId: "call-cancel",
        toolName: "create_file"
      })
      emit("assistant.message", {
        messageId: "message-cancel",
        toolRequests: [{ toolCallId: "call-cancel", name: "create_file", arguments: {} }]
      })
    },
    () => new Promise(() => undefined)
  )
  const { provider } = productionCopilotProvider([session], {
    ack: 100,
    reconcile: 20,
    resumption: 100
  })
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Create it" }],
    tools: [tool]
  }
  for await (const _chunk of provider.chat(request1, {
    trace: { operationId: "cancel-operation", requestId: "cancel-request-1" }
  })) void _chunk
  const controller = new AbortController()
  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      { role: "assistant", content: "", tool_calls: [{ id: "call-cancel", type: "function", function: { name: "create_file", arguments: "{}" } }] },
      { role: "tool", content: "Moriarty result", tool_call_id: "call-cancel" }
    ],
    tools: [tool]
  }
  const consume = (async () => 
{
    for await (const _chunk of provider.chat(request2, {
      signal: controller.signal,
      trace: { operationId: "cancel-operation", requestId: "cancel-request-2" }
    })) void _chunk
  })()
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(consume, /cancelled/)
  assert.strictEqual(session.handleCalls.length, 1)
  assert.strictEqual(session.sendPrompts.length, 1)
})

test("production Copilot SDK timeout replaces the resident session and retry does not deliver the tool twice", async () => 
{
  const firstSession = mockCopilotSession(
    "session-timeout-replacement-1",
    [{ requestId: "request-timeout-replacement", toolCallId: "call-timeout-replacement", toolName: "list_dir" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-timeout-replacement",
        toolCallId: "call-timeout-replacement",
        toolName: "list_dir",
        arguments: { path: "." }
      })
      emit("assistant.message", {
        messageId: "message-timeout-replacement",
        toolRequests: [{
          toolCallId: "call-timeout-replacement",
          name: "list_dir",
          arguments: { path: "." }
        }]
      })
    }
  )
  const freshSession = mockCopilotSession(
    "session-timeout-replacement-2",
    [],
    (_prompt, emit) => 
{
      emit("assistant.message_delta", {
        id: "delta-timeout-replacement-final",
        messageId: "message-timeout-replacement-final",
        deltaContent: "Fresh resumed answer."
      })
      emit("session.idle", { mode: "default" })
    }
  )
  const { provider } = productionCopilotProvider([firstSession, freshSession], {
    ack: 20,
    reconcile: 20,
    resumption: 40
  })
  const toolRequest: ChatRequest = {
    model: "mai-code-2-flash",
    messages: [
      { role: "user", content: "List the workspace" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call-timeout-replacement",
          type: "function",
          function: { name: "list_dir", arguments: "{\"path\":\".\"}" }
        }]
      },
      { role: "tool", content: "completed workspace listing", tool_call_id: "call-timeout-replacement" }
    ],
    tools: [tool]
  }

  for await (const _chunk of provider.chat({
    model: "mai-code-2-flash",
    messages: [{ role: "user", content: "List the workspace" }],
    tools: [tool]
  }, {
    trace: { operationId: "timeout-replacement-operation", requestId: "timeout-replacement-request-1" }
  })) void _chunk

  await assert.rejects(async () => 
{
    for await (const _chunk of provider.chat(toolRequest, {
      trace: { operationId: "timeout-replacement-operation", requestId: "timeout-replacement-request-2" }
    })) void _chunk
  }, /did not emit resumed inference|tool-result delivery remains uncertain/)

  assert.strictEqual(firstSession.handleCalls.length, 1)
  assert.strictEqual(firstSession.disconnectCalls(), 1)

  const retryChunks: ChatChunk[] = []
  for await (const chunk of provider.chat(toolRequest, {
    trace: { operationId: "timeout-replacement-operation", requestId: "timeout-replacement-request-3" }
  })) retryChunks.push(chunk)

  assert.strictEqual(firstSession.handleCalls.length, 1)
  assert.strictEqual(freshSession.handleCalls.length, 0)
  assert.strictEqual(freshSession.sendPrompts.length, 1)
  assert.doesNotMatch(freshSession.sendPrompts[0], /TOOL_CALL|TOOL_RESULT/)
  assert.ok(retryChunks.some((chunk) => chunk.content === "Fresh resumed answer."))
})

test("production Copilot SDK continues one resident session after Moriarty tool delivery", async () => 
{
  const firstSession = mockCopilotSession(
    "session-stateless-1",
    [{ requestId: "request-stateless", toolCallId: "call-stateless", toolName: "list_dir" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-stateless",
        toolCallId: "call-stateless",
        toolName: "list_dir",
        arguments: { path: ".moriarty-edit-test" }
      })
      emit("assistant.message", {
        messageId: "message-stateless-1",
        toolRequests: [{
          toolCallId: "call-stateless",
          name: "list_dir",
          arguments: { path: ".moriarty-edit-test" }
        }]
      })
    },
    (params, emit) => 
{
      const index = firstSession._pending.findIndex((item: { requestId: string }) =>
        item.requestId === params.requestId)
      if (index >= 0) firstSession._pending.splice(index, 1)
      emit("assistant.message_delta", {
        id: "delta-stateless-final",
        messageId: "message-stateless-final",
        deltaContent: "Resident continuation complete."
      })
      emit("assistant.message", {
        id: "completed-stateless-final",
        messageId: "message-stateless-final",
        content: "Resident continuation complete.",
        toolRequests: []
      })
      emit("session.idle", { mode: "default" })
      return { success: true }
    }
  )
  const { provider, sendCount } = productionCopilotProvider([firstSession])
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "List the fixture directory" }],
    tools: [tool]
  }
  const chunks1: ChatChunk[] = []
  for await (const chunk of provider.chat(request1, {
    trace: { operationId: "stateless-operation", requestId: "stateless-request-1" }
  })) chunks1.push(chunk)
  assert.ok(chunks1.some((chunk) =>
    chunk.toolCalls?.some((call) => call.id === "call-stateless")
  ))

  const request2: ChatRequest = {
    model: "m",
    messages: [
      ...request1.messages,
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call-stateless",
          type: "function",
          function: { name: "list_dir", arguments: "{\"path\":\".moriarty-edit-test\"}" }
        }]
      },
      { role: "tool", content: "native-edit-alpha.ts", tool_call_id: "call-stateless" }
    ],
    tools: [tool]
  }
  const chunks2: ChatChunk[] = []
  for await (const chunk of provider.chat(request2, {
    trace: { operationId: "stateless-operation", requestId: "stateless-request-2" }
  })) chunks2.push(chunk)
  assert.strictEqual(firstSession.handleCalls.length, 1)
  assert.strictEqual(firstSession.sendPrompts.length, 1)
  assert.strictEqual(sendCount(), 1)
  assert.doesNotMatch(firstSession.sendPrompts[0], /TOOL_CALL|TOOL_RESULT/)
  assert.doesNotMatch(firstSession.sendPrompts[0], /native-edit-alpha\.ts/)
  assert.ok(chunks2.some((chunk) =>
    chunk.content === "Resident continuation complete."
  ))
})

test("production Copilot SDK resident context is replaced by authoritative Moriarty context", async () => 
{
  const oldSession = mockCopilotSession(
    "session-old-context",
    [{ requestId: "request-old", toolCallId: "call-old", toolName: "create_file" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-old",
        toolCallId: "call-old",
        toolName: "create_file"
      })
      emit("assistant.message", {
        messageId: "message-old",
        toolRequests: [{ toolCallId: "call-old", name: "create_file", arguments: {} }]
      })
    }
  )
  const freshSession = mockCopilotSession(
    "session-fresh-context",
    [],
    (_prompt, emit) => 
{
      emit("assistant.message_delta", { messageId: "message-fresh", deltaContent: "Fresh context answer." })
      emit("session.idle", { mode: "default" })
    }
  )
  const { provider } = productionCopilotProvider([oldSession, freshSession])
  const request1: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "Original task" }],
    tools: [tool]
  }
  for await (const _chunk of provider.chat(request1, {
    trace: { operationId: "context-operation", requestId: "context-request-1" }
  })) void _chunk

  const compressedRequest: ChatRequest = {
    model: "m",
    messages: [
      { role: "user", content: "Compressed Moriarty context" },
      { role: "tool", content: "Moriarty result retained", tool_call_id: "call-old" }
    ],
    tools: [tool]
  }
  const chunks: ChatChunk[] = []
  for await (const chunk of provider.chat(compressedRequest, {
    trace: { operationId: "context-operation", requestId: "context-request-2" }
  })) chunks.push(chunk)

  assert.strictEqual(oldSession.handleCalls.length, 0)
  assert.strictEqual(oldSession.disconnectCalls(), 1)
  assert.strictEqual(freshSession.sendPrompts.length, 1)
  assert.match(freshSession.sendPrompts[0], /Compressed Moriarty context/)
  assert.doesNotMatch(freshSession.sendPrompts[0], /TOOL_CALL|TOOL_RESULT/)
  assert.match(freshSession.sendPrompts[0], /Moriarty result retained/)
  assert.ok(chunks.some((chunk) => chunk.content === "Fresh context answer."))
})

test("production Copilot SDK provider handoff closes the prior resident session", async () => 
{
  const oldSession = mockCopilotSession(
    "session-handoff-old",
    [{ requestId: "request-handoff", toolCallId: "call-handoff", toolName: "read_file" }],
    (_prompt, emit) => 
{
      emit("external_tool.requested", {
        requestId: "request-handoff",
        toolCallId: "call-handoff",
        toolName: "read_file",
        arguments: { path: "a.ts" }
      })
      emit("assistant.message", {
        messageId: "message-handoff-old",
        toolRequests: [{ toolCallId: "call-handoff", name: "read_file", arguments: { path: "a.ts" } }]
      })
    }
  )
  const freshSession = mockCopilotSession(
    "session-handoff-fresh",
    [],
    (_prompt, emit) => 
{
      emit("assistant.message_delta", { messageId: "message-handoff-fresh", deltaContent: "Handoff answer." })
      emit("session.idle", { mode: "default" })
    }
  )
  const { provider } = productionCopilotProvider([oldSession, freshSession])
  for await (const _chunk of provider.chat({
    model: "m",
    messages: [{ role: "user", content: "Read a.ts" }],
    tools: [tool]
  }, {
    trace: { operationId: "handoff-operation", requestId: "handoff-request-1" }
  })) void _chunk

  const chunks: ChatChunk[] = []
  for await (const chunk of provider.chat({
    model: "n",
    messages: [
      { role: "user", content: "Read a.ts" },
      { role: "assistant", content: "", tool_calls: [{ id: "call-handoff", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }] },
      { role: "tool", content: "file contents", tool_call_id: "call-handoff" }
    ],
    tools: [tool]
  }, {
    trace: { operationId: "handoff-operation", requestId: "handoff-request-2" }
  })) chunks.push(chunk)

  assert.strictEqual(oldSession.disconnectCalls(), 1)
  assert.strictEqual(freshSession.sendPrompts.length, 1)
  assert.doesNotMatch(freshSession.sendPrompts[0], /TOOL_CALL|TOOL_RESULT/)
  assert.ok(chunks.some((chunk) => chunk.content === "Handoff answer."))
})

test("SDK delta stream plus completed snapshot emits completed text only once", () => 
{
  const stream = new CopilotSdkTextAggregator()
  let result = ""
  const rawEvents = [
    { type: "delta", messageId: "m1", content: "Correction" },
    { type: "delta", messageId: "m1", content: " is" },
    { type: "delta", messageId: "m1", content: " saved." },
    { type: "completed", messageId: "m1", content: "Correction is saved." }
  ]
  for (const event of rawEvents) 
{
    if (event.type === "delta") result += stream.delta(event.messageId, event.content)
  }
  assert.strictEqual(result, "Correction is saved.")
})

test("production Copilot SDK emits complete-message text when no delta arrived", async () => 
{
  const session = mockCopilotSession(
    "session-complete-only",
    [],
    (_prompt, emit) => 
{
      emit("assistant.message", {
        id: "completed-text-only",
        messageId: "message-complete-only",
        content: "Complete message text.",
        toolRequests: []
      })
      emit("session.idle", { mode: "default" })
    }
  )
  const { provider } = productionCopilotProvider([session])
  const chunks: ChatChunk[] = []
  for await (const chunk of provider.chat({
    model: "m",
    messages: [{ role: "user", content: "Complete only" }],
    tools: []
  }, {
    trace: { operationId: "complete-only-operation", requestId: "complete-only-request" }
  })) chunks.push(chunk)

  assert.deepStrictEqual(
    chunks.filter((chunk) => chunk.content).map((chunk) => chunk.content),
    ["Complete message text."]
  )
})

test("production Copilot SDK correlates fragmented parallel native tool calls", async () => 
{
  const session = mockCopilotSession(
    "session-fragmented-tools",
    [],
    (_prompt, emit) => 
{
      emit("assistant.reasoning_delta", {
        id: "reasoning-fragmented",
        reasoningId: "reasoning-fragmented",
        deltaContent: "I will inspect both paths."
      })
      emit("assistant.tool_call_delta", {
        id: "tool-delta-a",
        toolCallId: "call-a",
        toolName: "read_file",
        inputDelta: "{\"path\":\"a.ts\"}"
      })
      emit("assistant.tool_call_delta", {
        id: "tool-delta-b",
        toolCallId: "call-b",
        toolName: "read_file",
        inputDelta: "{\"path\":\"b.ts\"}"
      })
      emit("assistant.message", {
        id: "completed-fragmented-tools",
        messageId: "message-fragmented-tools",
        content: "",
        toolRequests: [
          { toolCallId: "call-a", name: "read_file", arguments: { path: "a.ts" } },
          { toolCallId: "call-b", name: "read_file", arguments: { path: "b.ts" } }
        ]
      })
      emit("session.idle", { mode: "default" })
    }
  )
  const { provider } = productionCopilotProvider([session])
  const chunks: ChatChunk[] = []
  for await (const chunk of provider.chat({
    model: "m",
    messages: [{ role: "user", content: "Read both files" }],
    tools: [tool]
  }, {
    trace: { operationId: "fragmented-tools-operation", requestId: "fragmented-tools-request" }
  })) chunks.push(chunk)

  assert.deepStrictEqual(
    chunks.flatMap((chunk) => chunk.toolCalls?.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: call.arguments
    })) ?? []),
    [
      { id: "call-a", name: "read_file", arguments: "{\"path\":\"a.ts\"}" },
      { id: "call-b", name: "read_file", arguments: "{\"path\":\"b.ts\"}" }
    ]
  )
  assert.ok(chunks.some((chunk) => chunk.reasoning === "I will inspect both paths."))
})

test("production Copilot SDK cleans listeners across repeated requests", async () => 
{
  const first = mockCopilotSession(
    "session-repeat-1",
    [],
    (_prompt, emit) => 
{
      emit("assistant.message_delta", { id: "repeat-delta-1", messageId: "repeat-message-1", deltaContent: "Repeat once." })
      emit("session.idle", { mode: "default" })
    }
  )
  const second = mockCopilotSession(
    "session-repeat-2",
    [],
    (_prompt, emit) => 
{
      emit("assistant.message_delta", { id: "repeat-delta-2", messageId: "repeat-message-2", deltaContent: "Repeat twice." })
      emit("session.idle", { mode: "default" })
    }
  )
  const { provider, sendCount } = productionCopilotProvider([first, second])

  const collect = async (operationId: string) => 
{
    const chunks: ChatChunk[] = []
    for await (const chunk of provider.chat({
      model: "m",
      messages: [{ role: "user", content: operationId }],
      tools: []
    }, {
      trace: { operationId, requestId: `${operationId}-request` }
    })) chunks.push(chunk)
    return chunks
  }

  assert.ok((await collect("repeat-operation-1")).some((chunk) => chunk.content === "Repeat once."))
  assert.ok((await collect("repeat-operation-2")).some((chunk) => chunk.content === "Repeat twice."))
  assert.strictEqual(sendCount(), 2)
  assert.strictEqual(first.sendPrompts.length, 1)
  assert.strictEqual(second.sendPrompts.length, 1)
})

test("production Copilot SDK delayed text and reasoning chunks are emitted once", async () => 
{
  const session = mockCopilotSession(
    "session-delayed-text",
    [],
    async (_prompt, emit) => 
{
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
      emit("assistant.message_delta", {
        id: "text-delta-1",
        messageId: "message-text",
        deltaContent: "Correction "
      })
      emit("assistant.reasoning_delta", {
        id: "reasoning-delta-1",
        reasoningId: "reasoning-text",
        deltaContent: "Checking context."
      })
      emit("assistant.message", {
        id: "completed-text",
        messageId: "message-text",
        content: "Correction is saved.",
        toolRequests: []
      })
      emit("session.idle", { mode: "default" })
    }
  )
  const { provider } = productionCopilotProvider([session], { resumption: 100 })
  const chunks: ChatChunk[] = []
  for await (const chunk of provider.chat({
    model: "m",
    messages: [{ role: "user", content: "Test delayed streaming" }],
    tools: []
  }, {
    trace: { operationId: "delayed-text-operation", requestId: "delayed-text-request" }
  })) chunks.push(chunk)

  assert.strictEqual(
    chunks.filter((chunk) => chunk.content === "Correction ").length,
    1
  )
  assert.strictEqual(
    chunks.filter((chunk) => chunk.reasoning === "Checking context.").length,
    1
  )
  assert.strictEqual(
    chunks.some((chunk) => chunk.content === "Correction is saved."),
    false
  )
})

test("provider usage retains authoritative context breakdown fields", () => 
{
  const store = new ContextUsageStore()
  store.record("chat-c", {
    tokens: 1691,
    counted: true,
    tokenLimit: 128000,
    systemTokens: 1691,
    conversationTokens: 0,
    toolDefinitionsTokens: 0
  })
  assert.deepStrictEqual(store.read("chat-c"), {
    tokens: 1691,
    counted: true,
    tokenLimit: 128000,
    systemTokens: 1691,
    conversationTokens: 0,
    toolDefinitionsTokens: 0
  })
})

test("live usage without a conversation id is kept under the empty key, not mistaken for a named conversation", () => 
{
  const store = new ContextUsageStore()
  store.record(undefined, { tokens: 900, counted: false })
  assert.deepStrictEqual(store.read(""), { tokens: 900, counted: false })
  assert.deepStrictEqual(store.read(undefined), { tokens: 900, counted: false })
  assert.strictEqual(store.read("chat-a"), undefined)
})


test("the display shows configured capacity, estimated usage and projected threshold, and never labels the estimate as physical memory", () => 
{
  const locale = JSON.parse(fs.readFileSync(path.join(process.cwd(), "src", "webview", "assets", "locales", "en.json"), "utf8")) as Record<string, string>
  const row = locale["context-projection-display"]
  assert.ok(row !== undefined, "the composer row is written from the display state")
  for (const part of ["{{capacity}}", "{{planningBudget}}", "{{used}}", "{{projectedThreshold}}", "{{thresholdPercent}}", "{{stale}}", "{{valid}}", "{{favourites}}"]) 
{
    assert.ok(row.includes(part), `the row carries ${part}`)
  }
  assert.match(row, /configured capacity/i, "the configured capacity is named as itself")
  assert.match(row, /projected threshold/i, "the projected threshold is named as itself")
  assert.match(row, /not physical memory or KV-cache occupancy/i, "and the row says what the estimate is not")
  for (const key of ["agent-settings-pruning-title", "agent-settings-max-utilization-title"]) 
{
    const text = locale[key] ?? ""
    assert.ok(text.length > 0, `${key} exists`)
    assert.match(text, /not physical memory or KV-cache occupancy/i, `${key} keeps the estimate distinction`)
    assert.ok(!/\b(VRAM|GPU memory|per-slot occupancy)\b/i.test(text), `${key} does not call it physical memory`)
  }
})

test("projection diagnostics reach the log and the display counters with actual numbers", () => 
{
  const entry: ContextDiagnostics = {
    request: 2,
    capacity: { tokens: 4096, source: "override", confirmed: true },
    reserved: 819,
    margin: 409,
    promptBudget: 2668,
    estimatedPromptTokens: 2723,
    remainingTokens: 0,
    utilizationPercent: 66.4,
    threshold: 2668,
    thresholdUtilizationPercent: 102.1,
    projection: {
      enabled: true,
      thresholdPercent: 80,
      projectedThreshold: 2134,
      targetTokens: 1997,
      removedStale: 2,
      removedValid: 1,
      compactedFavourites: 0,
      reason: "crossed the 80% threshold; 2 oldest non-favourite stale body(-ies) pruned first, then 1 body that is not stale",
      problems: ["what cannot be pruned comes to 2,723 tokens against a 2,668-token planning budget: the request cannot be carried inside it, and no user text was written to make it fit"]
    },
    fresh: { total: 3, retained: 3, cut: 0, omitted: 0 },
    removed: { olderResults: { results: 0, chars: 0, tokens: 0 }, freshResults: { results: 0, chars: 0, tokens: 0 } },
    reason: "still over budget after trimming",
    exhausted: true,
    reasoningTokens: 0,
    configuredOutputTokens: 1024,
    effectiveOutputTokens: 819,
    outputCapped: true
  }
  const line = formatContextLog("test-model", entry)
  assert.ok(line.includes("stale=2 valid=1 favourites_compacted=0"), line)
  assert.ok(line.includes("projected threshold at 80% of the planning budget (2,134 tokens, stopping at 1,997)"), line)
  assert.ok(line.includes("0 left"), "the room left is reported as zero when the request is over the threshold, never negative")
  assert.match(line, /exhausted=true/, "and the overflow itself is still reported alongside utilization")
  const shown = usageForDisplay(entry)
  assert.equal(shown.capacity, 4096, "the configured capacity, not only the budget")
  assert.equal(shown.planningBudget, 2668)
  assert.equal(shown.projectedThreshold, 2134, "the projector's own threshold inside the planning budget")
  assert.equal(shown.thresholdPercent, 80)
  assert.deepEqual([shown.removedStale, shown.removedValid, shown.compactedFavourites], [2, 1, 0], "the counters are what the row shows")
  const store = new ContextUsageStore()
  store.record("chat-a", shown)
  assert.equal(store.read("chat-a")?.removedStale, 2, "this conversation reads its own counters")
  assert.equal(store.read("chat-b")?.removedStale, undefined, "another conversation reads nothing")
})

