import * as assert from "assert"
import { mkdtempSync, promises as fs,rmSync  } from "fs"
import os from "os"
import path from "path"
import * as vscode from "vscode"

import {
  ACTIVE_CHAT_PROVIDER_STORAGE_KEY,
  ACTIVE_INTENT_PROVIDER_STORAGE_KEY,
  TODO_EVENT_NAME
} from "../../common/constants"
import {
  isPromptCompilerEnabled,
  PROMPT_COMPILER_ENABLED_KEY,
  PROMPT_COMPILER_INSTRUCTIONS_FILE_KEY,
  PROMPT_COMPILER_INSTRUCTIONS_MODE_KEY,
  PROMPT_COMPILER_MAX_TURNS_KEY,
  PROMPT_COMPILER_PROVIDER_KEY,
  PROMPT_COMPILER_TRACE_KEY
} from "../../common/role-settings"
import { ChatCompletionMessage } from "../../common/types"
import { Chat, summarizeIntentHistory } from "../../extension/chat/index"
import { GenerationTracker } from "../../extension/generations"
import { ChatRequest, InferenceProvider, providerRegistry } from "../../extension/inference"
import { ExtensionBridge } from "../../extension/messaging/bridge"
import { TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"

const makeBridge = (emitted: Array<{ event: string; data: unknown }> = []) => ({
  emit: (event: string, data: unknown) => emitted.push({ event, data }),
  request: async () => undefined,
  handle: () => undefined,
  on: () => undefined,
  once: () => undefined,
  off: () => undefined,
  dispose: () => undefined
}) as unknown as ExtensionBridge

const COMPILED = "Review the parser, make the smallest safe fix, then run its focused test."
/** Answers as the Prompt Compiler, from the protocol in its system prompt. */
class ScriptedRoleModel implements InferenceProvider 
{
  public readonly id = "scripted-role-model"
  public requests: ChatRequest[] = []
  public compilerOutput?: string
  public failWith?: Error

  async *chat(request: ChatRequest) 
{
    this.requests.push(structuredClone(request))
    if (this.failWith) throw this.failWith
    yield {
      content: this.compilerOutput ?? JSON.stringify({ prompt: COMPILED })
    }
  }

  capabilities() 
{
    return ["chat" as const]
  }
}

const roleProvider = {
  id: "scripted-role-provider",
  label: "Scripted role provider",
  modelName: "scripted-role-model",
  provider: "scripted-role-model",
  type: "intent" as const
}

const promptStorageRoots = new Set<string>()
const originalSettings = new Map<string, { globalValue?: unknown; workspaceValue?: unknown }>()
const makeContext = (extra: Record<string, unknown> = {}, globals: Record<string, unknown> = { [ACTIVE_INTENT_PROVIDER_STORAGE_KEY]: roleProvider }) => 
{
  const root = mkdtempSync(path.join(os.tmpdir(), "moriarty-prompt-compiler-"))
  promptStorageRoots.add(root)
  return ({
    extensionUri: vscode.Uri.file(path.resolve(__dirname, "../../..")),
    globalStorageUri: vscode.Uri.file(path.join(root, "global")),
    storageUri: vscode.Uri.file(path.join(root, "storage")),
    globalState: { get: (key: string) => globals[key], update: async () => undefined },
    workspaceState: { get: () => undefined, update: async () => undefined },
    subscriptions: [],
    ...extra
  }) as unknown as vscode.ExtensionContext
}

const SETTING_KEYS = [
  PROMPT_COMPILER_ENABLED_KEY,
  PROMPT_COMPILER_PROVIDER_KEY,
  PROMPT_COMPILER_MAX_TURNS_KEY,
  PROMPT_COMPILER_TRACE_KEY,
  PROMPT_COMPILER_INSTRUCTIONS_MODE_KEY,
  PROMPT_COMPILER_INSTRUCTIONS_FILE_KEY,
  "chatToolsIntentCompilerEnabled",
  "chatToolsIntentCompilerMode",
  "chatBaseInstructionsMode",
  "chatBaseInstructionsFile"
]

const resetSettings = async () => 
{
  const settings = vscode.workspace.getConfiguration("moriarty")
  for (const key of SETTING_KEYS) 
{
    await settings.update(key, undefined, vscode.ConfigurationTarget.Global)
    await settings.update(key, undefined, vscode.ConfigurationTarget.Workspace)
  }
}

const setSetting = async (key: string, value: unknown) => 
{
  const settings = vscode.workspace.getConfiguration("moriarty")
  await settings.update(key, value, vscode.ConfigurationTarget.Global)
  await settings.update(key, value, vscode.ConfigurationTarget.Workspace)
}

suite("Prompt Compiler", () => 
{
  let model: ScriptedRoleModel

  setup(async () => 
{
    const settings = vscode.workspace.getConfiguration("moriarty")
    for (const key of SETTING_KEYS) 
{
      const inspection = settings.inspect<unknown>(key)
      originalSettings.set(key, {
        globalValue: inspection?.globalValue,
        workspaceValue: inspection?.workspaceValue
      })
    }
    await resetSettings()
    model = new ScriptedRoleModel()
    providerRegistry.register("scripted-role-model", { id: "scripted-role-model", create: () => model })
  })

  teardown(async () => 
{
    const settings = vscode.workspace.getConfiguration("moriarty")
    for (const key of SETTING_KEYS) 
{
      const original = originalSettings.get(key)
      await settings.update(key, original?.globalValue, vscode.ConfigurationTarget.Global)
      await settings.update(key, original?.workspaceValue, vscode.ConfigurationTarget.Workspace)
    }
    for (const root of promptStorageRoots) rmSync(root, { recursive: true, force: true })
    promptStorageRoots.clear()
  })

  test("the compiler is a disabled capability by default and never calls a provider then", async () => 
{
    const chat = new Chat(new GenerationTracker(), undefined, makeContext(), makeBridge(), undefined)
    try 
{
      assert.equal(isPromptCompilerEnabled(vscode.workspace.getConfiguration("moriarty")), false)
      const result = await chat.compilePrompt({ requestId: "disabled-1", prompt: "Fix the parser." })
      assert.equal(result.status, "disabled")
      assert.deepEqual(model.requests, [])
    }
 finally 
{
      chat.dispose()
    }
  })

  test("a legacy automatic mode alone does not enable compilation; a legacy enable flag does", async () => 
{
    const settings = () => vscode.workspace.getConfiguration("moriarty")
    await setSetting("chatToolsIntentCompilerMode", "always-refined")
    assert.equal(isPromptCompilerEnabled(settings()), false)
    await setSetting("chatToolsIntentCompilerEnabled", true)
    assert.equal(isPromptCompilerEnabled(settings()), true)
    await setSetting(PROMPT_COMPILER_ENABLED_KEY, false)
    assert.equal(isPromptCompilerEnabled(settings()), false, "the new key wins over its legacy value")
  })

  test("compiling returns only text for the composer: it creates no TODOs and sends no chat", async () => 
{
    await setSetting(PROMPT_COMPILER_ENABLED_KEY, true)
    const chatModel = new ScriptedRoleModel()
    providerRegistry.register("scripted-chat-executor", { id: "scripted-chat-executor", create: () => chatModel })
    const chatProvider = { ...roleProvider, id: "chat-provider", modelName: "chat-model", provider: "scripted-chat-executor", type: "chat" as const }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "moriarty-compile-only-"))
    const context = makeContext({}, { [ACTIVE_INTENT_PROVIDER_STORAGE_KEY]: roleProvider, [ACTIVE_CHAT_PROVIDER_STORAGE_KEY]: chatProvider })
    const repository = new TodoRepository(path.join(root, "todos.sqlite"))
    const emitted: Array<{ event: string; data: unknown }> = []
    const chat = new Chat(new GenerationTracker(), undefined, context, makeBridge(emitted), undefined, undefined, repository)
    const scope = {
      projectFingerprint: workspaceProjectFingerprint((vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.toString(true))),
      conversationId: "compile-only-chat"
    }
    try 
{
      const result = await chat.compilePrompt({ requestId: "compile-1", prompt: "Fix the parser.", conversationId: scope.conversationId })
      assert.deepEqual(result, { requestId: "compile-1", status: "compiled", prompt: COMPILED })
      assert.equal(model.requests.length, 1, "compiled exactly once")
      assert.equal(model.requests[0].model, "scripted-role-model")
      assert.deepEqual(chatModel.requests, [])
      assert.equal((await repository.getList(scope)).items.length, 0)
      assert.ok(!emitted.some(({ event }) => event === TODO_EVENT_NAME.changed))
    }
 finally 
{
      chat.dispose()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("a compiler failure is reported on its own without fallback", async () => 
{
    await setSetting(PROMPT_COMPILER_ENABLED_KEY, true)
    await setSetting(PROMPT_COMPILER_PROVIDER_KEY, "missing-compiler-provider")
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "moriarty-compile-isolation-"))
    const context = makeContext()
    const repository = new TodoRepository(path.join(root, "todos.sqlite"))
    const chat = new Chat(new GenerationTracker(), undefined, context, makeBridge(), undefined, undefined, repository)
    try 
{
      const compiled = await chat.compilePrompt({ requestId: "compile-missing", prompt: "Fix the parser." })
      assert.equal(compiled.status, "failed")
      assert.match(compiled.status === "failed" ? compiled.error : "", /missing-compiler-provider/)
      assert.deepEqual(model.requests, [], "no silent fallback to another provider")

    }
 finally 
{
      chat.dispose()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("compilation resolves default, custom, and None instructions while enforcing JSON", async () => 
{
    await setSetting(PROMPT_COMPILER_ENABLED_KEY, true)
    const chat = new Chat(new GenerationTracker(), undefined, makeContext(), makeBridge(), undefined)
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "moriarty-compiler-instructions-"))
    const customFile = path.join(root, "compiler.md")
    try 
{
      await chat.compilePrompt({ requestId: "instr-default", prompt: "Fix the bug in the parser." })
      let system = String(model.requests[0].messages[0]?.content ?? "")
      assert.match(system, /Refine a user request for a coding agent without changing its intent/)
      assert.match(system, /Return exactly one valid JSON object/)
      assert.doesNotMatch(system, /You are a helpful, respectful and honest coding assistant/)

      await fs.writeFile(customFile, "Compiler-only custom instructions")
      await setSetting(PROMPT_COMPILER_INSTRUCTIONS_FILE_KEY, customFile)
      await setSetting(PROMPT_COMPILER_INSTRUCTIONS_MODE_KEY, "custom")
      await chat.compilePrompt({ requestId: "instr-custom", prompt: "Use the custom compiler profile." })
      system = String(model.requests[1].messages[0]?.content ?? "")
      assert.match(system, /Compiler-only custom instructions/)
      assert.doesNotMatch(system, /Refine a user request for a coding agent/)
      assert.match(system, /Return exactly one valid JSON object/)

      await setSetting(PROMPT_COMPILER_INSTRUCTIONS_MODE_KEY, "none")
      await chat.compilePrompt({ requestId: "instr-none", prompt: "Run with no optional compiler instructions." })
      system = String(model.requests[2].messages[0]?.content ?? "")
      assert.doesNotMatch(system, /Compiler-only custom instructions/)
      assert.match(system, /Return exactly one valid JSON object/)
    }
 finally 
{
      await fs.rm(root, { recursive: true, force: true })
      chat.dispose()
    }
  })

  test("chat effective prompt preview uses only chat instructions", async () => 
{
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "moriarty-chat-instructions-"))
    const chatFile = path.join(root, "chat.md")
    const compilerFile = path.join(root, "compiler.md")
    await fs.writeFile(chatFile, "Chat-only base instructions")
    await fs.writeFile(compilerFile, "Compiler-only base instructions")
    await setSetting("chatBaseInstructionsFile", chatFile)
    await setSetting("chatBaseInstructionsMode", "custom")
    await setSetting(PROMPT_COMPILER_INSTRUCTIONS_FILE_KEY, compilerFile)
    await setSetting(PROMPT_COMPILER_INSTRUCTIONS_MODE_KEY, "custom")
    const chat = new Chat(new GenerationTracker(), undefined, makeContext({}, {}), makeBridge(), undefined)
    try 
{
      const preview = await chat.previewPromptInstructions("off")
      assert.match(preview.chatEffective, /Chat-only base instructions/)
      assert.doesNotMatch(preview.chatEffective, /Compiler-only base instructions/)
      assert.match(preview.intentEffective, /Compiler-only base instructions/)
      assert.doesNotMatch(preview.intentEffective, /Chat-only base instructions/)

      await setSetting("chatBaseInstructionsMode", "none")
      const nonePreview = await chat.previewPromptInstructions("off")
      assert.equal(nonePreview.chat.mode, "none")
      assert.doesNotMatch(nonePreview.chatEffective, /Chat-only base instructions/)
      assert.match(nonePreview.intentEffective, /Compiler-only base instructions/)
    }
 finally 
{
      await fs.rm(root, { recursive: true, force: true })
      chat.dispose()
    }
  })

  test("legacy base-instruction settings are still honored", async () => 
{
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "moriarty-legacy-instructions-"))
    const compilerFile = path.join(root, "compiler.md")
    await fs.writeFile(compilerFile, "Legacy compiler instructions")
    await setSetting("intentBaseInstructionsFile", compilerFile)
    await setSetting("intentBaseInstructionsMode", "custom")
    const chat = new Chat(new GenerationTracker(), undefined, makeContext({}, {}), makeBridge(), undefined)
    try 
{
      const preview = await chat.previewPromptInstructions("off")
      assert.match(preview.intentEffective, /Legacy compiler instructions/)
    }
 finally 
{
      await setSetting("intentBaseInstructionsFile", undefined)
      await setSetting("intentBaseInstructionsMode", undefined)
      await fs.rm(root, { recursive: true, force: true })
      chat.dispose()
    }
  })

  test("includes bounded prior prompt/response history as context only", async () => 
{
    await setSetting(PROMPT_COMPILER_ENABLED_KEY, true)
    await setSetting(PROMPT_COMPILER_MAX_TURNS_KEY, 1)
    const chat = new Chat(new GenerationTracker(), undefined, makeContext(), makeBridge(), undefined)
    const history: ChatCompletionMessage[] = [
      { role: "user", content: "First task prompt" },
      { role: "assistant", content: "First task response" },
      { role: "user", content: "Second task prompt" },
      { role: "assistant", content: "Second task response" }
    ]
    try 
{
      await chat.compilePrompt({ requestId: "history-1", prompt: "Fix the bug in the parser.", history })
      const user = String(model.requests[0].messages[1]?.content ?? "")
      assert.match(user, /Historical prior prompt\/response turns/)
      assert.match(user, /Second task prompt/)
      assert.doesNotMatch(user, /First task prompt/, "maxTurns bounds the history")
      assert.match(user, /Current draft:\nFix the bug in the parser\./)
    }
 finally 
{
      chat.dispose()
    }
  })

  test("uses the selected execution prompt when a refined prompt differs from the original user wording", () => 
{
    const history: ChatCompletionMessage[] = [
      { role: "user", content: "Original user wording", originalPrompt: "Original user wording", prompt: "Refined execution prompt" },
      { role: "assistant", content: "Final response" }
    ]
    const summary = summarizeIntentHistory(history, 1)
    assert.strictEqual(summary.pairs.length, 1)
    assert.strictEqual(summary.pairs[0].prompt, "Refined execution prompt")
    assert.strictEqual(summary.pairs[0].response, "Final response")
  })

  test("summarizes only completed history pairs", () => 
{
    const history: ChatCompletionMessage[] = [
      { role: "user", content: "First task prompt" },
      { role: "assistant", content: "First task response" },
      { role: "user", content: "Second task prompt" },
      { role: "assistant", content: "Second task response" },
      { role: "user", content: "Current prompt in progress" }
    ]
    const summary = summarizeIntentHistory(history, 2)
    assert.strictEqual(summary.maxLevels, 2)
    assert.strictEqual(summary.pairs.length, 2)
    assert.strictEqual(summary.pairs[0].promptLength, "First task prompt".length)
    assert.strictEqual(summary.pairs[1].responseLength, "Second task response".length)
  })

  test("trace mode is off by default and writes one credential-free trace per request when on", async () => 
{
    assert.strictEqual(vscode.workspace.getConfiguration("moriarty").get<boolean>(PROMPT_COMPILER_TRACE_KEY), false)
    await setSetting(PROMPT_COMPILER_ENABLED_KEY, true)
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "moriarty-compiler-trace-"))
    const chat = new Chat(new GenerationTracker(), undefined, makeContext({ globalStorageUri: { fsPath: temp }, storageUri: { fsPath: temp } }), makeBridge(), undefined)
    const traceDir = path.join(temp, "prompt-compiler-traces")
    try 
{
      await chat.compilePrompt({ requestId: "trace-off", prompt: "No trace." })
      await assert.rejects(fs.readdir(traceDir))

      await setSetting(PROMPT_COMPILER_TRACE_KEY, true)
      await chat.compilePrompt({ requestId: "trace-1", prompt: "Fix the parser.", history: [{ role: "user", content: "First task prompt" }, { role: "assistant", content: "First task response" }] })
      await chat.compilePrompt({ requestId: "trace-2", prompt: "Fix the parser again." })
      const files = await fs.readdir(traceDir)
      assert.strictEqual(files.length, 2)
      const traces = await Promise.all(files.map(async (file) => JSON.parse(await fs.readFile(path.join(traceDir, file), "utf8"))))
      assert.deepEqual(traces.map((trace) => trace.requestId).sort(), ["trace-1", "trace-2"])
      for (const trace of traces) 
{
        assert.equal(trace.provider.modelName, "scripted-role-model")
        assert.match(trace.request.user, /Fix the parser/)
        assert.match(trace.response, /"prompt"/)
        assert.doesNotMatch(JSON.stringify(trace), /api[_-]?key|Bearer\s+[A-Za-z0-9._~+/=-]+/i)
      }
    }
 finally 
{
      chat.dispose()
      await fs.rm(temp, { recursive: true, force: true })
    }
  })
})
