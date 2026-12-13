import * as assert from "assert"
import * as vscode from "vscode"

import { INFERENCE_PROVIDERS_STORAGE_KEY } from "../../common/constants"
import { API_PROVIDERS } from "../../common/constants/providers"
import { reconcileSelectedModel } from "../../common/provider-validation"
import { MoriartyProvider } from "../../common/types"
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
  globalStorageUri: vscode.Uri.file("/tmp/moriarty-provider-deletion-test"),
  subscriptions: []
} as unknown as vscode.ExtensionContext)

suite("Provider model reconciliation", () => 
{
  test("authoritative single-model discovery replaces only a missing model", () => 
{
    assert.deepStrictEqual(reconcileSelectedModel("old-model", { models: ["only-model"] }),
      { state: "replace", modelName: "only-model" })
    assert.deepStrictEqual(reconcileSelectedModel("only-model", { models: ["only-model"] }),
      { state: "preserve" })
  })

  test("multiple-model ambiguity and failed or incomplete discovery preserve the selection", () => 
{
    assert.deepStrictEqual(reconcileSelectedModel("old-model", { models: ["one", "two"] }),
      { state: "ambiguous", modelNames: ["one", "two"] })
    assert.deepStrictEqual(reconcileSelectedModel("old-model", { models: [], error: "pending" }),
      { state: "preserve" })
    assert.deepStrictEqual(reconcileSelectedModel("old-model", { models: [], error: "failed" }),
      { state: "preserve" })
    assert.deepStrictEqual(reconcileSelectedModel("old-model", { models: ["one"], authoritative: false }),
      { state: "preserve" })
  })

  test("window activation does not reconcile without new authoritative discovery", () => 
{
    const first = reconcileSelectedModel("copilot-selected", { models: ["copilot-selected"], authoritative: true })
    const focusChange = reconcileSelectedModel("copilot-selected", { models: ["copilot-selected"], authoritative: false })
    assert.deepStrictEqual(first, { state: "preserve" })
    assert.deepStrictEqual(focusChange, { state: "preserve" })
  })
})

suite("Provider deletion persistence", () => 
{
  test("deleted ChatGPT Plan stays deleted through reload and unrelated providers survive", async () =>
{
    const context = contextFor()
    const plan: MoriartyProvider = {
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
    const ollama: MoriartyProvider = {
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
    assert.strictEqual(reloaded.getActive("chat"), undefined)

    await reloaded.saveProviders({ [plan.id]: plan, [ollama.id]: ollama })
    assert.deepStrictEqual(Object.keys(await reloaded.getProviders()), [ollama.id])
  })

  test("automatic discovery cannot recreate a deleted provider but manual re-add can", async () =>
{
    const context = contextFor()
    const deleted: MoriartyProvider = {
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

    const rediscovered: MoriartyProvider = {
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


  test("missing provider and pending model discovery preserve the explicit selection", async () =>
  {
    const context = contextFor()
    const copilot: MoriartyProvider = {
      id: "copilot-1",
      label: "Copilot",
      modelName: "copilot-selected-model",
      provider: API_PROVIDERS.Copilot,
      type: "chat",
      apiKey: "",
      apiHostname: "",
      apiPath: "",
      apiProtocol: "https"
    }
    const store = new ProviderStore(context)
    await store.setActive("chat", copilot)

    await store.repairActive()
    assert.strictEqual(store.getActive("chat")?.id, copilot.id)
    assert.strictEqual(store.getActive("chat")?.modelName, "copilot-selected-model")
  })

  test("one store instance cannot initialize over another instance's selection", async () =>
  {
    const contextA = contextFor()
    const contextB = contextFor()
    const first = new ProviderStore(contextA)
    const second = new ProviderStore(contextB)
    const copilot: MoriartyProvider = {
      id: "copilot-a",
      label: "Copilot",
      modelName: "copilot-model",
      provider: API_PROVIDERS.Copilot,
      type: "chat",
      apiKey: "",
      apiHostname: "",
      apiPath: "",
      apiProtocol: "https"
    }
    const ollama: MoriartyProvider = {
      id: "ollama-b",
      label: "Ollama",
      modelName: "ollama-model",
      provider: API_PROVIDERS.Ollama,
      type: "chat",
      apiKey: "",
      apiHostname: "localhost",
      apiPort: 11434,
      apiPath: "",
      apiProtocol: "http"
    }
    await first.setActive("chat", copilot)
    await second.setActive("chat", ollama)
    await first.repairActive()
    await second.repairActive()

    assert.strictEqual(first.getActive("chat")?.id, copilot.id)
    assert.strictEqual(second.getActive("chat")?.id, ollama.id)
  })

  test("an active operation binding is not migrated by later provider discovery", async () =>
  {
    const context = contextFor()
    const copilot: MoriartyProvider = {
      id: "operation-copilot",
      label: "Copilot",
      modelName: "operation-model",
      provider: API_PROVIDERS.Copilot,
      type: "chat",
      apiKey: "",
      apiHostname: "",
      apiPath: "",
      apiProtocol: "https"
    }
    const jarvis: MoriartyProvider = {
      id: "jarvis-discovered",
      label: "Jarvis",
      modelName: "jarvis-model",
      provider: API_PROVIDERS.Ollama,
      type: "chat",
      apiKey: "",
      apiHostname: "localhost",
      apiPort: 11434,
      apiPath: "",
      apiProtocol: "http"
    }
    const store = new ProviderStore(context)
    await store.saveProviders({ [copilot.id]: copilot })
    await store.setActive("chat", copilot)
    await store.saveProviders({ [copilot.id]: copilot, [jarvis.id]: jarvis })
    await store.repairActive()

    assert.strictEqual(store.getActive("chat")?.id, copilot.id)
    assert.strictEqual(store.getActive("chat")?.modelName, "operation-model")
  })



  test("re-addition reconciles provider configuration but preserves the model binding", async () =>
  {
    const context = contextFor()
    const copilot: MoriartyProvider = {
      id: "copilot-readded",
      label: "Old Copilot label",
      modelName: "selected-model",
      provider: API_PROVIDERS.Copilot,
      type: "chat",
      apiKey: "",
      apiHostname: "old-host",
      apiPath: "",
      apiProtocol: "https"
    }
    const readded = {
      ...copilot,
      label: "Re-added Copilot",
      apiHostname: "new-host"
    }
    const store = new ProviderStore(context)
    await store.setActive("chat", copilot)
    await store.saveProviders({ [readded.id]: readded })
    await store.repairActive()

    assert.strictEqual(store.getActive("chat")?.id, readded.id)
    assert.strictEqual(store.getActive("chat")?.modelName, "selected-model")
    assert.strictEqual(store.getActive("chat")?.label, "Re-added Copilot")
  })

  test("raw provider storage remains the existing persisted provider map", async () =>
{
    const context = contextFor()
    const store = new ProviderStore(context)
    await store.saveProviders({})
    assert.deepStrictEqual(
      context.globalState.get<Record<string, MoriartyProvider>>(INFERENCE_PROVIDERS_STORAGE_KEY),
      {}
    )
  })
})
