import { MoriartyProvider } from "../../../common/types"
import { diagnosticEvent } from "../../diagnostics"
import { InferenceError } from "../errors"
import {
  ChatChunk,
  ChatRequest,
  FimChunk,
  InferenceCapability,
  InferenceModel,
  InferenceOptions,
  InferenceProvider
} from "../types"

import { CopilotSdkInferenceProvider } from "./copilot-sdk"

const vscodeRuntime = (): typeof import("vscode") => 
{
  try 
{
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("vscode") as typeof import("vscode")
  }
 catch 
{
    throw new InferenceError(
      "provider-unavailable",
      "GitHub Copilot is available only inside VS Code or an IDE that implements the VS Code Language Model API."
    )
  }
}

const lmError = (error: unknown): InferenceError => 
{
  if (error instanceof InferenceError) return error
  const code = typeof error === "object" && error && "code" in error
    ? String((error as { code?: unknown }).code)
    : ""
  const message = error instanceof Error ? error.message : String(error)
  if (/NoPermissions|permission/i.test(code + " " + message)) 
{
    return new InferenceError("authentication", message, { cause: error })
  }
  if (/Blocked/i.test(code)) 
{
    return new InferenceError("rate-limited", message, { cause: error })
  }
  if (/NotFound/i.test(code)) 
{
    return new InferenceError("model-unavailable", message, { cause: error })
  }
  if (/cancel/i.test(message)) 
{
    return new InferenceError("cancelled", message, { cause: error })
  }
  return new InferenceError("provider-unavailable", message, { cause: error })
}

export class CopilotInferenceProvider implements InferenceProvider 
{
  public readonly id: string
  private readonly _sdk: CopilotSdkInferenceProvider

  constructor(private readonly _config: MoriartyProvider) 
{
    this.id = _config.provider
    this._sdk = new CopilotSdkInferenceProvider(_config)
  }

  public capabilities(): InferenceCapability[] 
{
    return ["chat"]
  }

  public async models(options?: InferenceOptions): Promise<InferenceModel[]> 
{
    const selected = this._config.copilotTransport || "auto"
    const lmModels = async () => 
{
      const vscode = vscodeRuntime()
      const models = await vscode.lm.selectChatModels({ vendor: "copilot" })
      if (options?.signal?.aborted) 
{
        throw new InferenceError("cancelled", "Copilot model discovery was cancelled.")
      }
      return models.map((model) => ({
        id: model.id,
        name: model.name,
        capabilities: ["chat"] as InferenceCapability[],
        contextWindow: model.maxInputTokens
      }))
    }

    if (selected === "lm") 
{
      diagnosticEvent("transport", "copilot.transport", {
        provider: this.id
      }, { selected: "lm", effective: "lm" })
      try 
{
        return await lmModels()
      }
 catch (error) 
{
        throw lmError(error)
      }
    }
    if (selected === "sdk") 
{
      diagnosticEvent("transport", "copilot.transport", {
        provider: this.id
      }, { selected: "sdk", effective: "sdk" })
      return this._sdk.models(options)
    }
    if (await this._sdk.authenticated()) 
{
      diagnosticEvent("transport", "copilot.transport", {
        provider: this.id
      }, { selected: "auto", effective: "sdk" })
      return this._sdk.models(options)
    }
    diagnosticEvent("transport", "copilot.transport", {
      provider: this.id
    }, { selected: "auto", effective: "lm", reason: "sdk-not-authenticated" })
    try 
{
      return await lmModels()
    }
 catch (error) 
{
      throw lmError(error)
    }
  }

  private async resolveModel(model: string) 
{
    const vscode = vscodeRuntime()
    let models: import("vscode").LanguageModelChat[]
    try 
{
      models = await vscode.lm.selectChatModels({ vendor: "copilot", id: model })
    }
 catch (error) 
{
      throw lmError(error)
    }
    if (!models.length) 
{
      throw new InferenceError(
        "model-unavailable",
        `GitHub Copilot did not provide model "${model}".`
      )
    }
    return models[0]
  }

  public async *chat(
    request: ChatRequest,
    options?: InferenceOptions
  ): AsyncGenerator<ChatChunk> 
{
    const selected = this._config.copilotTransport || "auto"
    if (selected === "sdk") 
{
      diagnosticEvent("transport", "copilot.transport", {
        provider: this.id,
        model: request.model
      }, { selected: "sdk", effective: "sdk" })
      yield* this._sdk.chat(request, options)
      return
    }
    if (selected === "auto" && await this._sdk.authenticated()) 
{
      diagnosticEvent("transport", "copilot.transport", {
        provider: this.id,
        model: request.model
      }, { selected: "auto", effective: "sdk" })
      yield* this._sdk.chat(request, options)
      return
    }
    if (selected === "auto") 
{
      diagnosticEvent("transport", "copilot.transport", {
        provider: this.id,
        model: request.model
      }, { selected: "auto", effective: "lm", reason: "sdk-not-authenticated" })
    }
 else 
{
      diagnosticEvent("transport", "copilot.transport", {
        provider: this.id,
        model: request.model
      }, { selected: "lm", effective: "lm" })
    }
    let vscode: typeof import("vscode")
    try 
{
      vscode = vscodeRuntime()
    }
 catch 
{
      throw new InferenceError(
        "provider-unavailable",
        "VS Code LM transport is unavailable in this host."
      )
    }
    let model: import("vscode").LanguageModelChat
    try 
{
      model = await this.resolveModel(request.model)
    }
 catch (error) 
{
      throw lmError(error)
    }

    const systemParts: string[] = []
    const converted: import("vscode").LanguageModelChatMessage[] = []
    for (const message of request.messages || []) 
{
      const role = String(message.role || "user")
      const content = typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((part) =>
              typeof part === "string" ? part : JSON.stringify(part)
            ).join("\n")
          : ""
      if (role === "system") 
{
        systemParts.push(content)
      }
 else if (role === "tool") 
{
        const toolCallId = (message as { tool_call_id?: string }).tool_call_id
        if (toolCallId) 
{
          converted.push(vscode.LanguageModelChatMessage.User([
            new vscode.LanguageModelToolResultPart(toolCallId, [
              new vscode.LanguageModelTextPart(content)
            ])
          ]))
        }
      }
 else if (role === "assistant") 
{
        const calls = (
          message as {
            tool_calls?: Array<{
              id: string
              function: { name: string; arguments: string }
            }>
          }
        ).tool_calls
        if (calls?.length) 
{
          const parts: Array<
            import("vscode").LanguageModelTextPart |
            import("vscode").LanguageModelToolCallPart
          > = []
          if (content) parts.push(new vscode.LanguageModelTextPart(content))
          for (const call of calls) 
{
            let input: object = {}
            try 
{
              input = JSON.parse(call.function.arguments) as object
            }
 catch 
{
              input = { input: call.function.arguments }
            }
            parts.push(new vscode.LanguageModelToolCallPart(
              call.id,
              call.function.name,
              input
            ))
          }
          converted.push(vscode.LanguageModelChatMessage.Assistant(parts))
        }
 else 
{
          converted.push(vscode.LanguageModelChatMessage.Assistant(content))
        }
      }
 else 
{
        converted.push(vscode.LanguageModelChatMessage.User(content))
      }
    }
    if (systemParts.length) 
{
      const instruction = systemParts.join("\n\n")
      if (converted.length && converted[0].role === vscode.LanguageModelChatMessageRole.User) 
{
        const first = converted[0]
        converted[0] = vscode.LanguageModelChatMessage.User(
          `${instruction}\n\n${first.content}`
        )
      }
 else 
{
        converted.unshift(vscode.LanguageModelChatMessage.User(instruction))
      }
    }

    const source = new vscode.CancellationTokenSource()
    const abort = () => source.cancel()
    options?.signal?.addEventListener("abort", abort, { once: true })
    if (options?.signal?.aborted) abort()

    try 
{
      const response = await model.sendRequest(
        converted,
        {
          justification: "Moriarty agent request",
          ...(request.tools?.length
            ? {
                tools: request.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  inputSchema: tool.parameters
                })),
                toolMode: vscode.LanguageModelChatToolMode.Auto
              }
            : {})
        },
        source.token
      )
      const toolCalls: import("../types").ChatToolCall[] = []
      for await (const part of response.stream) 
{
        if (options?.signal?.aborted) throw new InferenceError("cancelled", "Copilot request was cancelled.")
        if (part instanceof vscode.LanguageModelTextPart) 
{
          if (part.value) yield { content: part.value }
        }
 else if (part instanceof vscode.LanguageModelToolCallPart) 
{
          const call = {
            id: part.callId,
            name: part.name,
            arguments: JSON.stringify(part.input)
          }
          toolCalls.push(call)
          yield {
            content: "",
            toolCallPreparations: [call]
          }
        }
      }
      yield {
        content: "",
        finishReason: "stop",
        ...(toolCalls.length ? { toolCalls } : {})
      }
    }
 catch (error) 
{
      if (options?.signal?.aborted) 
{
        throw new InferenceError("cancelled", "Copilot request was cancelled.", { cause: error })
      }
      const mapped = lmError(error)
      throw mapped
    }
 finally 
{
      options?.signal?.removeEventListener("abort", abort)
      source.dispose()
    }
  }

  public fim(): AsyncGenerator<FimChunk> 
{
    throw new InferenceError(
      "unsupported-capability",
      "GitHub Copilot does not expose a Moriarty fill-in-the-middle endpoint."
    )
  }
}
