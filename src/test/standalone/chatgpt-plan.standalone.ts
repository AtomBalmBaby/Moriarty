import * as assert from "node:assert"
import * as http from "node:http"
import { AddressInfo } from "node:net"
import { test } from "node:test"

import { API_PROVIDERS } from "../../common/constants"
import { MoriartyProvider } from "../../common/types"
import {
  isInferenceError,
  ProviderRegistry,
  readText
} from "../../extension/inference"
import {
  ChatGPTPlanInferenceProvider,
  redactChatGPTPlanModelMetadata
} from "../../extension/inference/adapters/chatgpt-plan"

interface Received {
  method?: string
  path?: string
  auth?: string
  body?: Record<string, unknown>
}

const sse = (events: object[]) =>
  events
    .map(
      (event) =>
        `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(
          event
        )}\n\n`
    )
    .join("")

const serve = async (
  handler: (
    request: Received,
    response: http.ServerResponse
  ) => void
) => 
{
  const received: Received[] = []
  const server = http.createServer((request, response) => 
{
    let raw = ""
    request.on("data", (chunk) => (raw += chunk))
    request.on("end", () => 
{
      let body: Record<string, unknown> | undefined
      if (raw) body = JSON.parse(raw) as Record<string, unknown>
      const item = {
        method: request.method,
        path: request.url,
        auth: request.headers.authorization,
        body
      }
      received.push(item)
      handler(item, response)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    received,
    models: `http://127.0.0.1:${port}/v1/models`,
    responses: `http://127.0.0.1:${port}/v1/responses`,
    close: () => server.close()
  }
}

const config: MoriartyProvider = {
  id: "plan",
  label: "ChatGPT Plan",
  modelName: "gpt-test",
  provider: API_PROVIDERS.ChatGPTPlan,
  type: "fim",
  reasoningEffort: "low"
}

const access = {
  async getAccessToken() 
{
    return "oauth-test-token"
  }
}

test("ChatGPT Plan lists visible models and streams a structured completion", async () => 
{
  const fake = await serve((request, response) => 
{
    if (request.path === "/v1/models") 
{
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(
        JSON.stringify({
          models: [
            {
              slug: "gpt-test",
              display_name: "GPT Test",
              visibility: "list"
            },
            {
              slug: "hidden",
              display_name: "Hidden",
              visibility: "internal"
            }
          ]
        })
      )
      return
    }

    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.end(
      sse([
        { type: "response.output_text.delta", delta: "await repo." },
        { type: "response.output_text.delta", delta: "findById(id)" },
        {
          type: "response.completed",
          response: {
            status: "completed",
            usage: { input_tokens: 42, output_tokens: 6 }
          }
        }
      ])
    )
  })

  try 
{
    const provider = new ChatGPTPlanInferenceProvider(config, access, {
      models: fake.models,
      responses: fake.responses
    })
    const models = await provider.models()
    assert.deepStrictEqual(models, [
      {
        id: "gpt-test",
        name: "GPT Test",
        capabilities: ["fim", "chat"]
      }
    ])

    const text = await readText(
      provider.fim({
        model: "gpt-test",
        prompt: "<PRE>legacy<SUF>legacy<MID>",
        prefix: "const user = ",
        suffix: ";\nreturn user",
        maxTokens: 512,
        temperature: 0.2,
        stop: ["</s>"],
        context: {
          language: "typescript",
          fileName: "src/user.ts",
          repoName: "example",
          prefix: "const user = ",
          suffix: ";\nreturn user",
          files: [
            {
              name: "src/repository.ts",
              text: "export const repo = { findById(id: string) {} }"
            }
          ]
        }
      })
    )
    assert.strictEqual(text, "await repo.findById(id)")

    const modelRequest = fake.received[0]
    assert.strictEqual(modelRequest.auth, "Bearer oauth-test-token")

    const inference = fake.received[1]
    assert.strictEqual(inference.path, "/v1/responses")
    assert.strictEqual(inference.auth, "Bearer oauth-test-token")
    assert.strictEqual(inference.body?.store, false)
    assert.strictEqual(inference.body?.stream, true)
    assert.strictEqual(inference.body?.temperature, undefined)
    assert.strictEqual(inference.body?.max_output_tokens, undefined)
    assert.strictEqual(inference.body?.top_p, undefined)
    assert.strictEqual(inference.body?.previous_response_id, undefined)
    assert.deepStrictEqual(inference.body?.reasoning, { effort: "low" })
    assert.strictEqual(inference.body?.service_tier, undefined)

    const input = JSON.stringify(inference.body?.input)
    assert.ok(input.includes("src/repository.ts"))
    assert.ok(input.includes("const user = "))
    assert.ok(input.includes("return user"))
    assert.ok(!input.includes("<PRE>legacy"))
  }
 finally 
{
    fake.close()
  }
})

test("ChatGPT Plan model diagnostics retain metadata and redact credentials and account identifiers", () => 
{
  const response = {
    models: [{
      slug: "gpt-6-luna",
      display_name: "GPT-6 Luna",
      visibility: "list",
      context_window: 1050000,
      max_output_tokens: 128000,
      nested: {
        account_id: "acct-secret",
        access_token: "secret",
        refresh_token: "secret",
        cookie: "session=secret",
        metadata: { retained: true }
      }
    }],
    request_id: "req-safe"
  }
  assert.deepStrictEqual(redactChatGPTPlanModelMetadata(response), {
    models: [{
      slug: "gpt-6-luna",
      display_name: "GPT-6 Luna",
      visibility: "list",
      context_window: 1050000,
      max_output_tokens: 128000,
      nested: {
        account_id: "[REDACTED]",
        access_token: "[REDACTED]",
        refresh_token: "[REDACTED]",
        cookie: "[REDACTED]",
        metadata: { retained: true }
      }
    }],
    request_id: "req-safe"
  })
})

test("ChatGPT Plan streams chat through the account Responses route", async () => 
{
  const fake = await serve((request, response) => 
{
    if (request.path !== "/v1/responses") 
{
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.end(
      sse([
        { type: "response.output_text.delta", delta: "Hello" },
        { type: "response.output_text.delta", delta: " from ChatGPT Plan" },
        {
          type: "response.completed",
          response: {
            status: "completed",
            usage: { input_tokens: 12, output_tokens: 4 }
          }
        }
      ])
    )
  })

  test("ChatGPT Plan chat sends and receives native function calls without leaking tool syntax", async () => 
{
    const fake = await serve((_request, response) => 
{
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.end(
        sse([
          { type: "response.output_text.delta", delta: "I will inspect the workspace." },
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              id: "item-1",
              call_id: "call-1",
              name: "read_file",
              arguments: "{\"path\":\"src/extension/tools/workspace.ts\",\"start_line\":865,\"end_line\":902}"
            }
          },
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              id: "item-2",
              call_id: "call-2",
              name: "find_files",
              arguments: "{\"enabled\":false,\"count\":0,\"label\":\"\",\"nested\":{\"value\":null},\"items\":[]}"
            }
          },
          {
            type: "response.completed",
            response: {
              status: "completed",
              usage: { input_tokens: 31, output_tokens: 9 }
            }
          }
        ])
      )
    })

    try 
{
      const provider = new ChatGPTPlanInferenceProvider(
        { ...config, type: "chat" },
        access,
        { responses: fake.responses }
      )
      const chunks = []
      for await (const chunk of provider.chat({
        model: "gpt-test",
        messages: [{ role: "user", content: "Inspect the workspace." }],
        tools: [
          {
            name: "read_file",
            description: "Read a file",
            parameters: { type: "object", properties: { path: { type: "string" } } }
          },
          {
            name: "find_files",
            description: "Find files",
            parameters: { type: "object", properties: { pattern: { type: "string" } } }
          }
        ]
      })) 
{
        chunks.push(chunk)
      }

      assert.ok(chunks.some((chunk) => chunk.content === "I will inspect the workspace."),
        "mixed assistant text is preserved")
      assert.deepStrictEqual(chunks.find((chunk) => chunk.toolCalls)?.toolCalls, [
        { id: "call-1", name: "read_file", arguments: "{\"path\":\"src/extension/tools/workspace.ts\",\"start_line\":865,\"end_line\":902}" },
        { id: "call-2", name: "find_files", arguments: "{\"enabled\":false,\"count\":0,\"label\":\"\",\"nested\":{\"value\":null},\"items\":[]}" }
      ])
      assert.deepStrictEqual(chunks.at(-1), {
        content: "",
        finishReason: "stop",
        usage: { promptTokens: 31, completionTokens: 9 },
        toolCalls: [
          { id: "call-1", name: "read_file", arguments: "{\"path\":\"src/extension/tools/workspace.ts\",\"start_line\":865,\"end_line\":902}" },
          { id: "call-2", name: "find_files", arguments: "{\"enabled\":false,\"count\":0,\"label\":\"\",\"nested\":{\"value\":null},\"items\":[]}" }
        ]
      })
      assert.deepStrictEqual(fake.received[0].body?.tools, [
        {
          type: "function",
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
          strict: false
        },
        {
          type: "function",
          name: "find_files",
          description: "Find files",
          parameters: { type: "object", properties: { pattern: { type: "string" } } },
          strict: false
        }
      ])
    }
 finally 
{
      fake.close()
    }
  })

  try 
{
    const provider = new ChatGPTPlanInferenceProvider(
      { ...config, type: "chat" },
      access,
      { responses: fake.responses }
    )
    const chunks = []
    for await (const chunk of provider.chat({
      model: "gpt-test",
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Say hello." },
        { role: "assistant", content: "Previous answer." },
        { role: "user", content: "Try again." }
      ],
      maxTokens: 8,
      temperature: 0
    })) 
{
      chunks.push(chunk)
    }

    assert.strictEqual(
      chunks.map((chunk) => chunk.content).join(""),
      "Hello from ChatGPT Plan"
    )
    assert.deepStrictEqual(chunks[chunks.length - 1], {
      content: "",
      finishReason: "stop",
      usage: { promptTokens: 12, completionTokens: 4 }
    })

    const inference = fake.received[0]
    assert.strictEqual(inference.auth, "Bearer oauth-test-token")
    assert.strictEqual(inference.body?.model, "gpt-test")
    assert.strictEqual(inference.body?.instructions, "Be concise.")
    assert.strictEqual(inference.body?.store, false)
    assert.strictEqual(inference.body?.stream, true)
    assert.strictEqual(inference.body?.temperature, undefined)
    assert.strictEqual(inference.body?.max_output_tokens, undefined)
    assert.strictEqual(inference.body?.top_p, undefined)
    assert.strictEqual(inference.body?.previous_response_id, undefined)
    assert.strictEqual(inference.body?.service_tier, undefined)
    assert.deepStrictEqual(inference.body?.reasoning, { effort: "low" })
    assert.deepStrictEqual(inference.body?.input, [
      { role: "user", content: "Say hello." },
      { role: "assistant", content: "Previous answer." },
      { role: "user", content: "Try again." }
    ])
  }
 finally 
{
    fake.close()
  }
})

test("ChatGPT Plan chat discards partial text after a terminal failure", async () => 
{
  const fake = await serve((request, response) => 
{
    if (request.path !== "/v1/responses") 
{
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.end(
      sse([
        { type: "response.output_text.delta", delta: "partial" },
        {
          type: "response.failed",
          response: {
            status: "failed",
            error: {
              code: "subscription_sharing_usage_limit_exceeded",
              message: "Plan usage limit reached"
            }
          }
        }
      ])
    )
  })

  try 
{
    const provider = new ChatGPTPlanInferenceProvider(
      { ...config, type: "chat" },
      access,
      { responses: fake.responses }
    )
    let shown = ""
    await assert.rejects(
      (async () => 
{
        for await (const chunk of provider.chat({
          model: "gpt-test",
          messages: [{ role: "user", content: "Hello" }]
        })) 
{
          shown += chunk.content
        }
      })(),
      /subscription_sharing_usage_limit_exceeded/
    )
    assert.strictEqual(shown, "")
  }
 finally 
{
    fake.close()
  }
})

test("ChatGPT Plan chat cancellation aborts the HTTP stream", async () => 
{
  let responseStarted!: () => void
  const started = new Promise<void>((resolve) => (responseStarted = resolve))
  let connectionClosed!: () => void
  const closed = new Promise<void>((resolve) => (connectionClosed = resolve))
  const fake = await serve((request, response) => 
{
    if (request.path !== "/v1/responses") 
{
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.write(
      sse([{ type: "response.output_text.delta", delta: "stale" }])
    )
    responseStarted()
    response.once("close", connectionClosed)
  })

  try 
{
    const provider = new ChatGPTPlanInferenceProvider(
      { ...config, type: "chat" },
      access,
      { responses: fake.responses }
    )
    const controller = new AbortController()
    const stream = provider.chat(
      {
        model: "gpt-test",
        messages: [{ role: "user", content: "Hello" }]
      },
      { signal: controller.signal }
    )[Symbol.asyncIterator]()
    const pending = stream.next()
    await started
    controller.abort()
    await assert.rejects(pending, /abort/i)
    await closed
  }
 finally 
{
    fake.close()
  }
})

test("ChatGPT Plan chat rejects every non-success terminal state", async () => 
{
  const cases = [
    {
      events: [
        { type: "response.output_text.delta", delta: "partial" },
        {
          type: "response.incomplete",
          response: {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" }
          }
        }
      ],
      expected: /incomplete: max_output_tokens/
    },
    {
      events: [
        { type: "response.output_text.delta", delta: "partial" },
        { type: "error", code: "server_error", message: "stream failed" }
      ],
      expected: /server_error: stream failed/
    },
    {
      events: [{ type: "response.output_text.delta", delta: "partial" }],
      expected: /ended without response.completed/
    }
  ]

  for (const scenario of cases) 
{
    const fake = await serve((request, response) => 
{
      if (request.path !== "/v1/responses") 
{
        response.writeHead(404)
        response.end()
        return
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.end(sse(scenario.events))
    })
    try 
{
      const provider = new ChatGPTPlanInferenceProvider(
        { ...config, type: "chat" },
        access,
        { responses: fake.responses }
      )
      let shown = ""
      await assert.rejects(
        (async () => 
{
          for await (const chunk of provider.chat({
            model: "gpt-test",
            messages: [{ role: "user", content: "Hello" }]
          })) 
{
            shown += chunk.content
          }
        })(),
        scenario.expected
      )
      assert.strictEqual(shown, "")
    }
 finally 
{
      fake.close()
    }
  }
})

test("ChatGPT Plan usage-limit terminal failures become rate-limited errors", async () => 
{
  const fake = await serve((request, response) => 
{
    if (request.path === "/v1/responses") 
{
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.end(
        sse([
          { type: "response.output_text.delta", delta: "partial" },
          {
            type: "response.failed",
            response: {
              status: "failed",
              error: {
                code: "subscription_sharing_usage_limit_exceeded",
                message: "Plan usage limit reached"
              }
            }
          }
        ])
      )
      return
    }
    response.writeHead(404)
    response.end()
  })

  try 
{
    const registry = new ProviderRegistry().register(
      API_PROVIDERS.ChatGPTPlan,
      {
        id: "chatgpt-plan-test",
        create: (providerConfig) =>
          new ChatGPTPlanInferenceProvider(providerConfig, access, {
            models: fake.models,
            responses: fake.responses
          })
      }
    )

    const stream = registry.resolve(config).fim({
      model: "gpt-test",
      prompt: "x",
      context: {
        prefix: "const x = ",
        suffix: ";"
      }
    })
    await assert.rejects(
      stream[Symbol.asyncIterator]().next(),
      (error: unknown) =>
        isInferenceError(error) && error.kind === "rate-limited"
    )
  }
 finally 
{
    fake.close()
  }
})


test("ChatGPT Plan usage-unavailable failures stay transient provider errors", async () => 
{
  const fake = await serve((request, response) => 
{
    if (request.path === "/v1/responses") 
{
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.end(
        sse([
          {
            type: "response.failed",
            response: {
              status: "failed",
              error: {
                code: "subscription_sharing_usage_unavailable",
                message: "Usage availability could not be checked"
              }
            }
          }
        ])
      )
      return
    }
    response.writeHead(404)
    response.end()
  })

  try 
{
    const registry = new ProviderRegistry().register(
      API_PROVIDERS.ChatGPTPlan,
      {
        id: "chatgpt-plan-test",
        create: (providerConfig) =>
          new ChatGPTPlanInferenceProvider(providerConfig, access, {
            models: fake.models,
            responses: fake.responses
          })
      }
    )

    await assert.rejects(
      readText(
        registry.resolve(config).fim({
          model: "gpt-test",
          prompt: "x",
          context: {
            prefix: "const x = ",
            suffix: ";"
          }
        })
      ),
      (error: unknown) =>
        isInferenceError(error) && error.kind === "provider-unavailable"
    )
  }
 finally 
{
    fake.close()
  }
})

test("ChatGPT Plan rejects incomplete and explicit error terminal events", async () => 
{
  for (const terminal of [
    {
      type: "response.incomplete",
      response: {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" }
      }
    },
    {
      type: "error",
      code: "server_error",
      message: "OpenAI stream failed"
    }
  ]) 
{
    const fake = await serve((request, response) => 
{
      if (request.path === "/v1/responses") 
{
        response.writeHead(200, { "Content-Type": "text/event-stream" })
        response.end(
          sse([
            { type: "response.output_text.delta", delta: "partial" },
            terminal
          ])
        )
        return
      }
      response.writeHead(404)
      response.end()
    })
    try 
{
      const provider = new ChatGPTPlanInferenceProvider(config, access, {
        responses: fake.responses
      })
      await assert.rejects(
        readText(
          provider.fim({
            model: "gpt-test",
            prompt: "x",
            context: { prefix: "const x = ", suffix: ";" }
          })
        ),
        terminal.type === "response.incomplete"
          ? /incomplete: max_output_tokens/
          : /server_error: OpenAI stream failed/
      )
    }
 finally 
{
      fake.close()
    }
  }
})

test("ChatGPT Plan rejects a stream that ends after deltas without completion", async () => 
{
  const fake = await serve((request, response) => 
{
    if (request.path === "/v1/responses") 
{
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.end(
        sse([{ type: "response.output_text.delta", delta: "partial" }])
      )
      return
    }
    response.writeHead(404)
    response.end()
  })
  try 
{
    const provider = new ChatGPTPlanInferenceProvider(config, access, {
      responses: fake.responses
    })
    await assert.rejects(
      readText(
        provider.fim({
          model: "gpt-test",
          prompt: "x",
          context: { prefix: "const x = ", suffix: ";" }
        })
      ),
      /ended without response.completed/
    )
  }
 finally 
{
    fake.close()
  }
})

test("ChatGPT Plan cancellation aborts the HTTP stream", async () => 
{
  let responseStarted!: () => void
  const started = new Promise<void>((resolve) => (responseStarted = resolve))
  let connectionClosed!: () => void
  const closed = new Promise<void>((resolve) => (connectionClosed = resolve))
  const fake = await serve((request, response) => 
{
    if (request.path === "/v1/responses") 
{
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.write(
        sse([{ type: "response.output_text.delta", delta: "stale" }])
      )
      responseStarted()
      response.once("close", connectionClosed)
      return
    }
    response.writeHead(404)
    response.end()
  })
  try 
{
    const provider = new ChatGPTPlanInferenceProvider(config, access, {
      responses: fake.responses
    })
    const controller = new AbortController()
    const iterable = provider.fim(
      {
        model: "gpt-test",
        prompt: "x",
        context: { prefix: "const x = ", suffix: ";" }
      },
      { signal: controller.signal }
    )
    const stream = iterable[Symbol.asyncIterator]()
    const pending = stream.next()
    await started
    controller.abort()
    await assert.rejects(pending, /abort/i)
    await closed
  }
 finally 
{
    fake.close()
  }
})
