/**
 * Provider configuration handoff for the managed native engine.
 *
 * The existing ProviderStore remains the sole authority for provider
 * configuration; nothing is duplicated into a second settings mechanism and
 * no credential is exposed. The managed engine receives its configuration
 * through the engine's documented explicit path (`--providers-config=FILE`),
 * read by the engine through its existing provider configuration
 * interpretation:
 *
 *  - When the store is file-backed, that file is handed to the engine
 *    directly — the authoritative configuration itself.
 *  - When providers live in global state, which the engine cannot read, a
 *    derived handoff file is written into the native engine storage root with
 *    credentials stripped (gateway tokens live in secret storage and are
 *    already removed on save; the derivation strips any inline value
 *    defensively). The file is regenerated on every managed start, so provider
 *    edits are picked up by the next launch. The store remains the authority;
 *    the file is a handoff, not a second configuration.
 *
 * The engine operates normally with no provider configuration; an absent
 * configuration is reported by the engine, never accommodated.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

import { ExtensionContext } from "vscode"

import { MORIARTY_PROVIDERS_FILENAME } from "../../common/constants"
import { ProviderStore } from "../providers/store"

export interface ManagedEngineProviderCatalogEntry
{
  id: string
  label: string
  model: string
  type: string
}

/**
 * Resolve the provider configuration path handed to a managed native engine.
 * Returns the authoritative file when the store is file-backed; otherwise
 * writes the derived credential-free handoff into the engine storage root and
 * returns its path.
 */
export const resolveManagedEngineProviderConfiguration = (
  context: ExtensionContext,
  engineStorageRoot: string
): string =>
{
  const store = new ProviderStore(context)

  const fileBacked = store.fileBackedPath()

  if (fileBacked !== undefined)
    return fileBacked

  // Providers live in global state, which the engine cannot read. The derived
  // handoff carries the current list with credentials stripped.
  const providers = store.getProvidersSnapshot()

  const stripped: Record<string, unknown> = {}

  for (const [id, provider] of Object.entries(providers))
    stripped[id] = { ...provider, apiKey: "" }

  mkdirSync(engineStorageRoot, { recursive: true })

  const target = path.join(engineStorageRoot, MORIARTY_PROVIDERS_FILENAME)

  writeFileSync(target, JSON.stringify(stripped, null, 2), "utf8")

  return target
}

export const readManagedEngineProviderCatalog = (
  context: ExtensionContext,
  engineStorageRoot: string
): ManagedEngineProviderCatalogEntry[] =>
{
  const store = new ProviderStore(context)
  const fileBacked = store.fileBackedPath()
  let providers: Record<string, { id?: unknown; label?: unknown; modelName?: unknown; type?: unknown }> = {}

  if (fileBacked !== undefined)
  {
    try
    {
      providers = JSON.parse(readFileSync(fileBacked, "utf8")) as typeof providers
    }
    catch
    {
      providers = {}
    }
  }
  else
  {
    providers = store.getProvidersSnapshot() as typeof providers
  }

  if (Object.keys(providers).length === 0)
  {
    try
    {
      const handoff = path.join(engineStorageRoot, MORIARTY_PROVIDERS_FILENAME)
      providers = JSON.parse(readFileSync(handoff, "utf8")) as typeof providers
    }
    catch
    {
      providers = {}
    }
  }

  return Object.entries(providers).map(([id, provider]) => ({
    id: typeof provider.id === "string" ? provider.id : id,
    label: typeof provider.label === "string" ? provider.label : id,
    model: typeof provider.modelName === "string" ? provider.modelName : "",
    type: typeof provider.type === "string" ? provider.type : "chat"
  }))
}