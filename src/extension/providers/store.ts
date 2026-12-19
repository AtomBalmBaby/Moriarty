import { TextDecoder, TextEncoder } from "util"
import { ExtensionContext, Uri, window, workspace } from "vscode"

import {
  ACTIVE_CHAT_PROVIDER_STORAGE_KEY,
  ACTIVE_EMBEDDINGS_PROVIDER_STORAGE_KEY,
  ACTIVE_FIM_PROVIDER_STORAGE_KEY,
  ACTIVE_INTENT_PROVIDER_STORAGE_KEY,
  DELETED_INFERENCE_PROVIDERS_STORAGE_KEY,
  EVENT_NAME,
  GLOBAL_STORAGE_KEY,
  INFERENCE_PROVIDERS_STORAGE_KEY,
  MORIARTY_PROVIDERS_FILENAME
} from "../../common/constants"
import { messageOf } from "../../common/errors"
import { PROVIDER_TYPES, ProviderType } from "../../common/provider-validation"
import { MoriartyProvider } from "../../common/types"

export type Providers = Record<string, MoriartyProvider>

export type DeletedProviderConfig = { id: string; signature: string }

const ACTIVE_KEYS: Record<ProviderType, string> = {
  chat: ACTIVE_CHAT_PROVIDER_STORAGE_KEY,
  intent: ACTIVE_INTENT_PROVIDER_STORAGE_KEY,
  fim: ACTIVE_FIM_PROVIDER_STORAGE_KEY,
  embedding: ACTIVE_EMBEDDINGS_PROVIDER_STORAGE_KEY
}

/**
 * Where providers live. The list is either in global state or in a JSON
 * file (a setting); the active chat / FIM / embedding provider is a
 * separate global-state entry each, so the request paths can read it
 * without touching the list.
 *
 * Nothing here talks to the webview: the store is usable from activation,
 * before any sidebar exists, which is when first-run setup happens.
 */
export class ProviderStore 
{
  private readonly _location: string

  constructor(private readonly _context: ExtensionContext) 
{
    this._location =
      workspace.getConfiguration("moriarty").get("providerStorageLocation") ||
      "globalState"
  }

  /* ---------------------------------------------------------------------- */
  /*  The list                                                               */
  /* ---------------------------------------------------------------------- */

  public async getProviders(): Promise<Providers> 
{
    const providers =
      this._location === "file"
        ? await this._readFile()
        : this._context.globalState.get<Providers>(INFERENCE_PROVIDERS_STORAGE_KEY)
    const raw = providers && typeof providers === "object" ? providers : {}
    return Object.fromEntries(
      Object.entries(raw).filter(([, provider]) => !this.isDeleted(provider))
    )
  }

  public async saveProviders(providers: Providers): Promise<void> 
{
    const kept = Object.fromEntries(
      Object.entries(providers).filter(([, provider]) => !this.isDeleted(provider))
    )
    if (this._location === "file") 
{
      await this._writeFile(kept)
    }
  else
{
      await this._context.globalState.update(
        INFERENCE_PROVIDERS_STORAGE_KEY,
        kept
      )
    }
  }

  public async hasProviders(): Promise<boolean> 
{
    return Object.keys(await this.getProviders()).length > 0
  }

  /**
   * The file path when this store is file-backed; undefined otherwise. Used
   * only for handing the existing provider configuration to a managed native
   * engine; the store remains the authority.
   */
  public fileBackedPath(): string | undefined
  {
    return this._location === "file" ? this._fileUri().fsPath : undefined
  }

  /**
   * A synchronous snapshot of the current provider list from global state,
   * with deleted providers filtered. Used only for handing the configuration
   * to a managed native engine; the store remains the sole authority.
   */
  public getProvidersSnapshot(): Providers
  {
    const raw = this._context.globalState.get<Providers>(INFERENCE_PROVIDERS_STORAGE_KEY)
    const providers = raw && typeof raw === "object" ? raw : {}
    return Object.fromEntries(
      Object.entries(providers).filter(([, provider]) => !this.isDeleted(provider))
    )
  }

  /**
   * A file-backed store that is empty may be a fresh switch from global
   * state; carry the old list over rather than starting from nothing.
   */
  public async migrateLegacy(): Promise<boolean> 
{
    if (this._location !== "file") return false
    if (await this.hasProviders()) return false
    const legacy = this._context.globalState.get<Providers>(
      INFERENCE_PROVIDERS_STORAGE_KEY
    )
    if (!legacy || Object.keys(legacy).length === 0) return false
    await this.saveProviders(legacy)
    return true
  }

  /* ---------------------------------------------------------------------- */
  /*  Active providers                                                       */
  /* ---------------------------------------------------------------------- */

  public getActive(type: ProviderType): MoriartyProvider | undefined 
{
    return this._context.globalState.get<MoriartyProvider>(ACTIVE_KEYS[type])
  }

  public async setActive(type: ProviderType, provider?: MoriartyProvider) 
{
    await this._context.globalState.update(ACTIVE_KEYS[type], provider)
    if (type === "chat") 
{
      await this._context.globalState.update(
        `${EVENT_NAME.moriartyGlobalContext}-${GLOBAL_STORAGE_KEY.selectedModel}`,
        provider?.modelName
      )
    }
  }

  private _deleted(): DeletedProviderConfig[]
{
    return this._context.globalState.get<DeletedProviderConfig[]>(
      DELETED_INFERENCE_PROVIDERS_STORAGE_KEY
    ) || []
  }

  private _signature(provider: MoriartyProvider): string
{
    const hostname = provider.apiHostname || ""
    const port = provider.apiPort ?? ""
    const protocol = provider.apiProtocol || ""
    const path = provider.apiPath || ""
    const device = provider.deviceId || ""
    return [provider.provider, asType(provider.type), hostname, port, protocol, path, device].join("|")
  }

  public isDeleted(provider: MoriartyProvider): boolean
{
    const deleted = this._deleted()
    return deleted.some((entry) =>
      (provider.id && entry.id === provider.id) || entry.signature === this._signature(provider)
    )
  }

  public async rememberDeleted(provider: MoriartyProvider): Promise<void>
{
    const deleted = this._deleted()
    const entry: DeletedProviderConfig = { id: provider.id, signature: this._signature(provider) }
    const next = deleted.filter((item) =>
      item.id !== entry.id && item.signature !== entry.signature
    )
    next.push(entry)
    await this._context.globalState.update(DELETED_INFERENCE_PROVIDERS_STORAGE_KEY, next)
  }

  public async allowProvider(provider: MoriartyProvider): Promise<void>
{
    const deleted = this._deleted()
    const signature = this._signature(provider)
    const next = deleted.filter((item) =>
      item.id !== provider.id && item.signature !== signature
    )
    await this._context.globalState.update(DELETED_INFERENCE_PROVIDERS_STORAGE_KEY, next)
  }

  public async allowProviders(providers: MoriartyProvider[]): Promise<void>
{
    for (const provider of providers) await this.allowProvider(provider)
  }

  /**
   * Adds providers to the list and makes each the active one for its job
   * where that job has none yet. Returns the types whose active entry
   * changed, so a caller with a webview can announce them.
   */
  public async addAll(providers: MoriartyProvider[]): Promise<ProviderType[]> 
{
    const eligible = providers.filter((provider) => !this.isDeleted(provider))
    const all = await this.getProviders()
    const activated: ProviderType[] = []
    for (const provider of eligible) all[provider.id] = provider
    await this.saveProviders(all)
    for (const provider of eligible)
{
      const type = asType(provider.type)
      if (this.getActive(type)) continue
      await this.setActive(type, provider)
      activated.push(type)
    }
    return activated
  }

  /**
   * An active entry that cannot be found is preserved until it is either
   * explicitly deleted or explicitly replaced by the user. Initialization
   * must never turn an unavailable selection into a different provider.
   */
  public async repairActive(): Promise<void>
  {
    const providers = await this.getProviders()
    for (const type of PROVIDER_TYPES)
    {
      const active = this.getActive(type)
      if (!active) continue
      if (this.isDeleted(active))
      {
        await this.setActive(type, undefined)
        continue
      }
      if (!providers[active.id])
      {
        // Preserve genuinely unavailable selections for diagnostics and
        // for a future reload/re-addition of the same provider.
        continue
      }
      // Reconcile provider configuration without changing the selected
      // provider or model binding.
      const reconciled = {
        ...providers[active.id],
        modelName: active.modelName
      }
      await this.setActive(type, reconciled)
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  File backing                                                            */
  /* ---------------------------------------------------------------------- */

  private _fileUri() 
{
    return Uri.joinPath(this._context.globalStorageUri, MORIARTY_PROVIDERS_FILENAME)
  }

  private async _readFile(): Promise<Providers | undefined> 
{
    try 
{
      const content = await workspace.fs.readFile(this._fileUri())
      return JSON.parse(new TextDecoder().decode(content)) as Providers
    }
 catch 
{
      return undefined
    }
  }

  private async _writeFile(providers: Providers): Promise<void> 
{
    try 
{
      await workspace.fs.createDirectory(this._context.globalStorageUri)
      const content = JSON.stringify(providers, null, 2)
      await workspace.fs.writeFile(
        this._fileUri(),
        new TextEncoder().encode(content)
      )
    }
 catch (e) 
{
      console.error(e)
      window.showErrorMessage(
        `moriarty could not write ${MORIARTY_PROVIDERS_FILENAME}: ${
          messageOf(e)
        }`
      )
      throw e
    }
  }
}

export const asType = (type: string): ProviderType =>
  type === "fim" || type === "embedding" || type === "intent" ? type : "chat"
