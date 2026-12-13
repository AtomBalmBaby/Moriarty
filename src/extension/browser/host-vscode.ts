/**
 * Builds the `NativeBrowserHost` from the actual VS Code API surface.
 *
 * This is the only module that imports `vscode` for the browser capability: the adapter
 * and the tool stay provider-independent and testable against a fake host. Every surface
 * is feature-detected, because the proposed `browser` API is gated by
 * `enabledApiProposals: ["browser"]` in the manifest and the LM tool surface depends on
 * the window's chat feature being active (`workbench.browser.enableChatTools`, default
 * true in both installed distributions).
 *
 * Consent: `invokeLmTool` calls `vscode.lm.invokeTool` without a `toolInvocationToken`,
 * which surfaces the host's own consent behavior on first use. That is preserved, never
 * bypassed: Moriarty's approval architecture gates the mutations at the tool boundary,
 * and the host gates the LM tool at its own boundary.
 */
import * as vscode from "vscode"

import { LM_BROWSER_TOOLS, NativeBrowserHost, type BrowserTabLike, type BrowserTabShowOptions, type LmToolPartLike, type LmToolResultLike } from "./types"

const asTab = (tab: unknown): BrowserTabLike => tab as BrowserTabLike

export const vscodeBrowserHost = (): NativeBrowserHost => {
  const win = vscode.window as unknown as Record<string, unknown>
  const lm = vscode.lm as unknown as Record<string, unknown>
  const proposed = Array.isArray(win.browserTabs) && typeof win.openBrowserTab === "function"
  // The LM tool surface and invoke function are read live: the native browser tools
  // register when the workbench browser tool set activates, which may happen after the
  // adapter is constructed, so capabilities are re-probed rather than frozen once.
  const liveToolIds = (): readonly string[] =>
    Array.isArray(lm.tools) ? (lm.tools as Array<{ name?: string }>).map((tool) => tool?.name ?? "").filter(Boolean) : []
  const liveInvoke = (): ((toolId: string, options: { input: Record<string, unknown> }) => Promise<unknown>) | undefined =>
    typeof lm.invokeTool === "function" ? (lm.invokeTool as (toolId: string, options: { input: Record<string, unknown> }) => Promise<unknown>) : undefined

  return {
    product: vscode.env?.appHost ?? "editor",
    version: vscode.version,
    get browserTabs(): readonly BrowserTabLike[] {
      return proposed ? ((win.browserTabs as unknown[]).map(asTab)) : []
    },
    ...(proposed
      ? {
        openBrowserTab: async (url: string, options?: BrowserTabShowOptions) =>
          asTab(await (win.openBrowserTab as (url: string, options?: BrowserTabShowOptions) => Promise<unknown>)(url, options)),
        ...(typeof win.onDidOpenBrowserTab === "function"
          ? { onDidOpenBrowserTab: (listener: (tab: BrowserTabLike) => void) => (win.onDidOpenBrowserTab as (listener: (tab: BrowserTabLike) => void) => vscode.Disposable)(listener) }
          : {}),
        ...(typeof win.onDidCloseBrowserTab === "function"
          ? { onDidCloseBrowserTab: (listener: (tab: BrowserTabLike) => void) => (win.onDidCloseBrowserTab as (listener: (tab: BrowserTabLike) => void) => vscode.Disposable)(listener) }
          : {}),
        ...(typeof win.onDidChangeBrowserTabState === "function"
          ? { onDidChangeBrowserTabState: (listener: (tab: BrowserTabLike) => void) => (win.onDidChangeBrowserTabState as (listener: (tab: BrowserTabLike) => void) => vscode.Disposable)(listener) }
          : {})
      }
      : {}),
    get lmToolIds(): readonly string[] {
      return liveToolIds()
    },
    get invokeLmTool(): NativeBrowserHost["invokeLmTool"] {
      const invoke = liveInvoke()
      if (!invoke) return undefined
      return async (toolId: string, input: Record<string, unknown>): Promise<LmToolResultLike> => {
        const result = (await invoke(toolId, { input })) as { parts?: unknown[] }
        return { parts: (result?.parts ?? []) as LmToolPartLike[] }
      }
    },
    executeCommand: async (command: string, ...args: unknown[]) => vscode.commands.executeCommand(command, ...args)
  }
}

/** Whether this host exposes any browser surface at all, for offering the tool at registration. */
export const hostHasBrowserCapability = (host: NativeBrowserHost): boolean =>
  (Array.isArray(host.browserTabs) && host.browserTabs.length >= 0 && typeof host.openBrowserTab === "function") ||
  host.lmToolIds.some((id) => id === LM_BROWSER_TOOLS.list || id === LM_BROWSER_TOOLS.open || id === LM_BROWSER_TOOLS.screenshot)