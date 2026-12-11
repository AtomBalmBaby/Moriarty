import * as assert from "assert"
import * as vscode from "vscode"

import { INFERENCE_PROVIDERS_STORAGE_KEY } from "../../common/constants"
import { API_PROVIDERS } from "../../common/constants/providers"
import { TwinnyProvider } from "../../common/types"
import { ProviderStore } from "../../extension/providers/store"

class MemoryMemento implements vscode.Memento
{
  private readonly _values = new Map<string, unknown>()

  keys(): readonly string[]
  {
    return [...this._values.keys()]
  }

  get<T>(key: string, fallback?: T): T | undefined
  {
    return this._values.has(key) ? (this._values.get(key) as T) : fallback
  }

  async update(key: string, value: unknown): Promise<void>
  {
    this._values.set(key, value)
  }
}

const contextFor = (): vscode.ExtensionContext => ({
  globalState: new MemoryMemento(),
  globalStorageUri: vscode.Uri.file("/tmp/twinny-provider-deletion-test"),
  subscriptions: []
} as unknown as vscode.ExtensionContext)

suite("Provider deletion persistence", () =>
{
  test("deleted ChatGPT Plan stays deleted through reload and unrelated providers survive", async () =>
{
    const context = contextFor()
    const plan: TwinnyProvider = {
      id: "plan-1",
      label: "ChatGPT Plan",
      modelName: "gpt-5",
      provider: API_PROVIDERS.ChatGPTPlan,
      type: "chat",
      apiKey: "",
      apiHostname: "",
      apiPath: "",
      apiProtocol: "https"
    }
    const ollama: TwinnyProvider = {
      id: "ollama-1",
      label: "Ollama",
      modelName: "llama",
      provider: API_PROVIDERS.Ollama,
      type: "chat",
      apiKey: "",
      apiHostname: "localhost",
      apiPort: 11434,
      apiPath: "",
      apiProtocol: "http"
    }

    const first = new ProviderStore(context)
    await first.saveProviders({ [plan.id]: plan, [ollama.id]: ollama })
    await first.setActive("chat", plan)
    await first.rememberDeleted(plan)
    await first.saveProviders({ [ollama.id]: ollama })

    const reloaded = new ProviderStore(context)
    await reloaded.repairActive()
    assert.deepStrictEqual(Object.keys(await reloaded.getProviders()), [ollama.id])
    assert.strictEqual(reloaded.getActive("chat")?.id, ollama.id)

    await reloaded.saveProviders({ [plan.id]: plan, [ollama.id]: ollama })
    assert.deepStrictEqual(Object.keys(await reloaded.getProviders()), [ollama.id])
  })

  test("automatic discovery cannot recreate a deleted provider but manual re-add can", async () =>
{
    const context = contextFor()
    const deleted: TwinnyProvider = {
      id: "old-ollama",
      label: "Ollama",
      modelName: "llama",
      provider: API_PROVIDERS.Ollama,
      type: "chat",
      apiKey: "",
      apiHostname: "localhost",
      apiPort: 11434,
      apiPath: "",
      apiProtocol: "http"
    }

    const store = new ProviderStore(context)
    await store.saveProviders({ [deleted.id]: deleted })
    await store.rememberDeleted(deleted)

    const rediscovered: TwinnyProvider = {
      ...deleted,
      id: "new-discovery-id",
      label: "Ollama discovered again"
    }
    await store.saveProviders({ [rediscovered.id]: rediscovered })
    assert.strictEqual((await store.getProviders())[rediscovered.id], undefined)

    await store.allowProvider(rediscovered)
    await store.saveProviders({ [rediscovered.id]: rediscovered })
    assert.strictEqual((await store.getProviders())[rediscovered.id]?.id, rediscovered.id)
  })

  test("raw provider storage remains the existing persisted provider map", async () =>
{
    const context = contextFor()
    const store = new ProviderStore(context)
    await store.saveProviders({})
    assert.deepStrictEqual(
      context.globalState.get<Record<string, TwinnyProvider>>(INFERENCE_PROVIDERS_STORAGE_KEY),
      {}
    )
  })
})
