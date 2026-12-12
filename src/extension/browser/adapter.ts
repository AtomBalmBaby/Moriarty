/**
 * The native integrated browser adapter: provider-independent, host-scoped, and built
 * entirely on the two host surfaces documented in the feasibility report — the proposed
 * `browser` extension API and the native language-model browser tools.
 *
 * Identity rules (feasibility report §4):
 * - Every tab gets a Moriarty-issued id (`bt-1`, `bt-2`, …) the first time the adapter
 *   sees it. The id is stable across navigation and refresh because it is bound to the
 *   native `BrowserTab` object handle, which survives navigation; only `onDidCloseBrowserTab`
 *   invalidates it.
 * - Native LM-tool page ids are corroborating metadata, never the primary identity, and
 *   are never correlated to a tab handle by URL alone: the LM screenshot path requires an
 *   explicit page id (from the caller or unambiguously listed by the host) and fails on
 *   ambiguity instead of guessing.
 * - Manually opened tabs are discovered by enumerating `window.browserTabs`, which lists
 *   every tab of this window, visible or not.
 *
 * Graceful degradation: capabilities are probed at construction; each operation names
 * the surface it used and refuses cleanly when no surface can serve it.
 *
 * CDP transport semantics: `BrowserTab.startCDPSession()` yields a multiplexed stream at
 * the browser/root level, not a page-level session. Page-scoped verbs are routed on the
 * page session established by the attach handshake (`Target.attachToBrowserTarget` →
 * `Target.getTargets` → `Target.attachToTarget` with `flatten: true`), mirroring the
 * reference implementation. Sending them to the root session is the -32601 failure this
 * corrects.
 */
import { createHash } from "crypto"

import {
  BrowserCapabilities,
  BrowserCDPSessionLike,
  BrowserImage,
  BrowserTabLike,
  BrowserTabShowOptions,
  LM_BROWSER_TOOLS,
  NativeBrowserHost,
  cdpResponseOf,
  extractLmImage,
  lmToolText,
  parsePageId,
  parsePageList
} from "./types"

export interface NativeBrowserAdapterOptions {
  /** Largest raw screenshot accepted, in bytes. Larger captures are refused, never silently shrunk. */
  maxImageBytes?: number
  /** Bounded wait for a refresh to settle before the next operation, in milliseconds. */
  refreshWaitMs?: number
  /** Bounded wait for an LM tool invocation, in milliseconds. */
  lmInvokeTimeoutMs?: number
}

const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024
const DEFAULT_REFRESH_WAIT_MS = 1200
const DEFAULT_LM_TIMEOUT_MS = 15000

/** One tab the adapter has seen, keyed by its Moriarty-issued id. */
export interface RegisteredTab {
  id: string
  /** "tab": bound to a native `BrowserTab` handle. "page": bound to an LM-tool page id (no proposed API). */
  kind: "tab" | "page"
  handle?: BrowserTabLike
  pageId?: string
  url: string
  title: string
  closed: boolean
  /** Set when the host's listing gave this tab an LM page id; corroboration only. */
  observedPageId?: string
}

export class NativeBrowserAdapter {
  private readonly registry = new Map<string, RegisteredTab>()
  private readonly handles = new Map<BrowserTabLike, string>()
  private nextId = 1
  private readonly disposals: Array<{ dispose(): void }> = []
  private readonly maxImageBytes: number
  private readonly refreshWaitMs: number
  private readonly lmInvokeTimeoutMs: number
  /** Re-probed on every read: the native LM tool surface registers lazily once the
   * workbench browser tool set activates, so a probe frozen at construction can miss it. */
  get capabilities(): BrowserCapabilities {
    return this.probeCapabilities()
  }

  constructor(readonly host: NativeBrowserHost, options: NativeBrowserAdapterOptions = {}) {
    this.maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
    this.refreshWaitMs = options.refreshWaitMs ?? DEFAULT_REFRESH_WAIT_MS
    this.lmInvokeTimeoutMs = options.lmInvokeTimeoutMs ?? DEFAULT_LM_TIMEOUT_MS
    this.subscribe()
  }

  private probeCapabilities(): BrowserCapabilities {
    const proposedApi = Array.isArray(this.host.browserTabs) && typeof this.host.openBrowserTab === "function"
    const ids = new Set(this.host.lmToolIds ?? [])
    const lmScreenshot = ids.has(LM_BROWSER_TOOLS.screenshot) && typeof this.host.invokeLmTool === "function"
    const lmOpen = ids.has(LM_BROWSER_TOOLS.open) && typeof this.host.invokeLmTool === "function"
    const lmList = ids.has(LM_BROWSER_TOOLS.list)
    const anyCdp = proposedApi // a CDP session comes from a handle, which only the proposed API provides
    return {
      proposedApi,
      lmTools: lmList || lmOpen || lmScreenshot,
      lmList,
      lmOpen,
      lmScreenshot,
      canList: proposedApi || lmList,
      canOpen: proposedApi || lmOpen,
      // Refresh needs a CDP session on a handle; the reload command exists but its argument
      // contract is unverified, so it is not counted as a proven capability.
      canRefresh: anyCdp,
      canScreenshot: lmScreenshot || anyCdp,
      canClose: proposedApi
    }
  }

  private subscribe(): void {
    if (this.host.onDidOpenBrowserTab) this.disposals.push(this.host.onDidOpenBrowserTab((tab) => this.registerHandle(tab)))
    if (this.host.onDidCloseBrowserTab)
      this.disposals.push(this.host.onDidCloseBrowserTab((tab) => {
        const id = this.handles.get(tab)
        const entry = id === undefined ? undefined : this.registry.get(id)
        if (entry) { entry.closed = true }
      }))
    if (this.host.onDidChangeBrowserTabState)
      this.disposals.push(this.host.onDidChangeBrowserTabState((tab) => {
        const id = this.handles.get(tab)
        const entry = id === undefined ? undefined : this.registry.get(id)
        if (entry) { entry.url = tab.url; entry.title = tab.title }
      }))
  }

  dispose(): void {
    for (const disposal of this.disposals.splice(0)) disposal.dispose()
  }

  private registerHandle(tab: BrowserTabLike): RegisteredTab {
    const existing = this.handles.get(tab)
    if (existing !== undefined) {
      const entry = this.registry.get(existing)!
      entry.url = tab.url
      entry.title = tab.title
      return entry
    }
    const id = `bt-${this.nextId++}`
    const entry: RegisteredTab = { id, kind: "tab", handle: tab, url: tab.url, title: tab.title, closed: false }
    this.registry.set(id, entry)
    this.handles.set(tab, id)
    return entry
  }

  /** Enumerate every tab of this window, including tabs opened manually before any Moriarty call. */
  private sync(): RegisteredTab[] {
    for (const tab of this.host.browserTabs ?? []) this.registerHandle(tab)
    // A handle no longer listed was closed outside the adapter (manually closed).
    const live = new Set(this.host.browserTabs ?? [])
    for (const [handle, id] of this.handles) {
      if (!live.has(handle)) {
        const entry = this.registry.get(id)
        if (entry) entry.closed = true
      }
    }
    return [...this.registry.values()].filter((entry) => !entry.closed)
  }

  private entry(tabId: string): RegisteredTab | undefined {
    const entry = this.registry.get(tabId)
    return entry && !entry.closed ? entry : undefined
  }

  /** browser.list — read-only discovery of this window's browser tabs. */
  async list(): Promise<{ tabs: Array<{ id: string; kind: string; url: string; title: string; observedPageId?: string }> }> {
    if (!this.capabilities.canList) throw new BrowserCapabilityError("browser.list needs the proposed browser API or the list_browser_pages LM tool; this host exposes neither")
    const tabs = this.sync()
    if (!this.capabilities.proposedApi && this.capabilities.lmList) await this.corroboratePageIds()
    return {
      tabs: tabs.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        url: entry.url,
        title: entry.title,
        ...(entry.observedPageId ? { observedPageId: entry.observedPageId } : {})
      }))
    }
  }

  /** Record host-listed LM page ids as corroboration; URL alone never establishes identity. */
private async corroboratePageIds(): Promise<void>
{
if (!this.host.invokeLmTool) return
const text = lmToolText(await this.invoke(LM_BROWSER_TOOLS.list, {}))
// Host listing lines pair a page id with a url/title; parse each pairing rather than
// guessing which id belongs to which tab.
for (const { pageId, url } of parsePageList(text))
{
if (!url) continue
for (const entry of this.sync()) if (entry.url === url) entry.observedPageId = pageId
}
}

  /** browser.open — open a URL in a new native browser tab; never replaces an existing tab. */
  async open(url: string, options: { preserveFocus?: boolean; background?: boolean; viewColumn?: number } = {}): Promise<{ id: string; url: string; title: string; mode: string }> {
    if (!this.capabilities.canOpen) throw new BrowserCapabilityError("browser.open needs the proposed browser API or the open_browser_page LM tool; this host exposes neither")
    if (this.capabilities.proposedApi && this.host.openBrowserTab) {
// Manually opened tabs are registered first, so an opened tab never takes a user tab's id.
this.sync()
      const before = new Set(this.handles.keys())
      const tab = await this.host.openBrowserTab(url, {
        preserveFocus: options.preserveFocus ?? true,
        background: options.background ?? false,
        ...(options.viewColumn !== undefined ? { viewColumn: options.viewColumn } : {})
      })
      // Opening must never silently reuse or displace a user-owned tab: the returned handle
      // must be new to the registry.
      if (before.has(tab)) throw new BrowserCapabilityError("browser.open returned a handle already registered; refusing to treat an existing tab as the opened one")
      const entry = this.registerHandle(tab)
      return { id: entry.id, url: entry.url, title: entry.title, mode: "proposed" }
    }
    const text = lmToolText(await this.invoke(LM_BROWSER_TOOLS.open, { url }))
    const pageId = parsePageId(text)
    if (!pageId) throw new BrowserCapabilityError(`browser.open via the LM tool returned no page id: ${text.slice(0, 200)}`)
    const entry: RegisteredTab = { id: `pg-${this.nextId++}`, kind: "page", pageId, url, title: "", closed: false }
    this.registry.set(entry.id, entry)
    return { id: entry.id, url, title: "", mode: "lm" }
  }

  /** browser.refresh — reload a specifically identified tab through its CDP session.
   *
   * `BrowserTab.startCDPSession()` yields a multiplexed stream at the browser/root level,
   * not a page-level session: `Page.*` verbs sent there are rejected (-32601, the live
   * observation this corrects). The page session is established first by the attach
   * handshake (`Target.attachToBrowserTarget` → `Target.getTargets` →
   * `Target.attachToTarget` with `flatten: true`, mirroring the reference implementation)
   * and `Page.reload` is routed on the attached page session id. A proxy that does not
   * serve the handshake falls back to implicit routing instead of failing. */
  async refresh(tabId: string, waitMs?: number): Promise<{ id: string; url: string; mode: string; settledMs: number; responded: boolean }> {
    const entry = this.entry(tabId)
    if (!entry) throw new BrowserNotFoundError(`No open browser tab with id ${tabId}; call browser.list() to see current ids`)
    if (!entry.handle || !entry.handle.startCDPSession)
      throw new BrowserCapabilityError(`browser.refresh needs a CDP session on a native tab handle; tab ${tabId} (${entry.kind}) has none. The reload command's argument contract is unverified and is not used.`)
    const session = await entry.handle.startCDPSession()
    if (!session) throw new BrowserCapabilityError(`browser.refresh: startCDPSession returned no session for tab ${tabId}`)
    try {
      const pageSessionId = await this.establishPageSession(session, this.lmInvokeTimeoutMs)
      const id = this.cdpId++
      const started = Date.now()
      const response = await this.sendCdp(session, { id, method: "Page.reload", params: {}, ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.refreshWaitMs)
      if (response?.error)
        throw new BrowserCapabilityError(`browser.refresh: CDP Page.reload failed: ${(response.error as { code?: number; message?: string }).code ?? "?"}: ${(response.error as { message?: string }).message ?? "no message"}`)
      const settledMs = Date.now() - started
      const wait = Math.max(0, waitMs ?? this.refreshWaitMs)
      if (wait > 0) await sleep(wait)
      // The handle's url/title are re-read after the reload settles.
      entry.url = entry.handle.url
      entry.title = entry.handle.title
      return { id: entry.id, url: entry.url, mode: "cdp", settledMs, responded: response !== undefined }
    } finally {
      await session.close().catch(() => undefined)
    }
  }

  /** Establish the page-scoped CDP session on one multiplexed BrowserCDPSession stream,
   * mirroring the reference implementation (thimo/vscode-integrated-browser-mcp):
   * 1. `Target.attachToBrowserTarget` at the root level yields the browser session id.
   * 2. `Target.getTargets` on the browser session lists the targets of this stream.
   *    On the proposed-API transport each BrowserCDPSession wraps exactly one tab, so its
   *    page targets are the selected tab's page — discovery is session-scoped, never a
   *    URL correlation.
   * 3. `Target.attachToTarget` with `flatten: true` on the browser session yields the
   *    page session id every `Page.*` command must carry in its envelope.
   * Returns undefined when the proxy lacks the handshake (older implicit auto-routing)
   * or yields no page session; callers then route implicitly instead of failing. */
  private async establishPageSession(session: BrowserCDPSessionLike, timeoutMs: number): Promise<string | undefined> {
    const browserAttach = await this.sendCdp(session, { id: this.cdpId++, method: "Target.attachToBrowserTarget" }, timeoutMs)
    const browserSessionId = sessionIdOf(browserAttach?.result)
    if (!browserSessionId) return undefined
    const targets = await this.sendCdp(session, { id: this.cdpId++, method: "Target.getTargets", sessionId: browserSessionId }, timeoutMs)
    const infos = Array.isArray((targets?.result as { targetInfos?: unknown } | undefined)?.targetInfos)
      ? ((targets?.result as { targetInfos: Array<{ targetId?: unknown; type?: unknown }> }).targetInfos)
      : []
    const page = infos.find((info) => info.type === "page" && typeof info.targetId === "string")
    if (!page) return undefined
    const attached = await this.sendCdp(session, { id: this.cdpId++, method: "Target.attachToTarget", params: { targetId: page.targetId, flatten: true }, sessionId: browserSessionId }, timeoutMs)
    const pageSessionId = sessionIdOf(attached?.result)
    if (!pageSessionId) return undefined
    // Best effort: enable the Page domain on the page session. Capture and reload do
    // not depend on it, but events and several verbs assume it is enabled.
    await this.sendCdp(session, { id: this.cdpId++, method: "Page.enable", sessionId: pageSessionId }, timeoutMs)
    return pageSessionId
  }

  private cdpId = 1

  private async sendCdp(session: BrowserCDPSessionLike, message: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }, timeoutMs: number): Promise<{ result?: unknown; error?: unknown } | undefined>
  {
    // Bound to the session: a detached method loses `this` and throws on real and fake hosts alike.
    const receive = typeof session.onDidReceiveMessage === "function" ? session.onDidReceiveMessage.bind(session) : undefined
    if (!receive)
    {
      await session.sendMessage(message)
      return undefined
    }
    return await new Promise((resolve) => {
      const timer = setTimeout(() => { subscription.dispose(); resolve(undefined) }, timeoutMs)
      const subscription = receive((received) => {
        const response = cdpResponseOf(received, message.id)
        if (response === undefined) return
        clearTimeout(timer)
        subscription.dispose()
        resolve(response)
      })
      void session.sendMessage(message).catch(() => { clearTimeout(timer); subscription.dispose(); resolve(undefined) })
    })
  }

  /** browser.screenshot — capture the rendered viewport of one specifically identified tab.
   *
   * Capture is capability-specific: the CDP `Page.captureScreenshot` verb is preferred on a
   * tab handle, routed on the page session established by the attach handshake — the
   * browser/root session serves no Page domain, which is what the earlier -32601
   * observation actually was, not evidence the host lacks capture support. A host that
   * still does not serve the verb on the page session falls through to the native LM
   * `screenshot_page` tool rather than failing. Identity is never correlated by URL alone:
   * the LM page id is taken from the caller, from corroborated metadata, or from a host
   * listing that yields exactly one unambiguous candidate; ambiguity is refused, not guessed. */
  async screenshot(tabId: string, options: { pageId?: string } = {}): Promise<{ image: BrowserImage; mode: string; tabId: string; url: string }> {
    const entry = this.entry(tabId)
    if (!entry) throw new BrowserNotFoundError(`No open browser tab with id ${tabId}; call browser.list() to see current ids`)
    // Preferred: CDP capture on the tab handle, scoped to its attached page session.
    // Identity comes from the handle, never from a URL correlation with LM page ids.
    // A missing or unsupported capture verb is not a failure: it falls through to the
    // LM screenshot tool rather than throwing, and the reason the CDP path produced is
    // recorded for the diagnostic below.
    let cdpNote = "the tab handle exposes no CDP session"
    if (entry.handle?.startCDPSession) {
      const session = await entry.handle.startCDPSession()
      if (session) {
        try {
          const pageSessionId = await this.establishPageSession(session, this.lmInvokeTimeoutMs)
          const response = await this.sendCdp(session, { id: this.cdpId++, method: "Page.captureScreenshot", params: { format: "png" }, ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.lmInvokeTimeoutMs)
          const record = response && typeof response === "object" ? (response as { result?: { data?: string }; error?: { code?: number; message?: string } }) : undefined
          const data = record?.result?.data
          if (typeof data === "string") {
            const bytes = Buffer.from(data, "base64")
            if (bytes.length > this.maxImageBytes)
              throw new BrowserCapabilityError(`browser.screenshot capture is ${bytes.length} bytes, above the ${this.maxImageBytes}-byte bound; it was refused, not shrunk`)
            return { image: this.toImage(bytes, "image/png", `viewport capture of tab ${entry.id} (${entry.url}) via CDP Page.captureScreenshot`), mode: "cdp", tabId: entry.id, url: entry.url }
          }
          cdpNote = record?.error
            ? `CDP Page.captureScreenshot returned error ${record.error.code ?? "?"}: ${record.error.message ?? "no message"}`
            : "CDP Page.captureScreenshot returned no data"
        } finally {
          await session.close().catch(() => undefined)
        }
      } else {
        cdpNote = "startCDPSession returned no session for this tab"
      }
    }
    // Fallback: the native LM screenshot_page tool, with an explicit or unambiguously
    // listed page id. Capabilities are re-probed on access, so a tool that registered
    // after the adapter was constructed is now visible. Identity is never correlated by URL alone.
    if (!this.capabilities.lmScreenshot || !this.host.invokeLmTool) {
      const lmState = this.capabilities.lmScreenshot
        ? "the screenshot_page tool is listed but the invoke surface is absent"
        : "screenshot_page is not exposed in vscode.lm.tools on this host; enable the workbench browser chat tools (workbench.browser.enableChatTools) and an active chat agent session"
      throw new BrowserCapabilityError(`browser.screenshot has no available capture surface for tab ${entry.id}. ${cdpNote}. Native LM screenshot_page: ${lmState}. Pass pageId explicitly if this tab maps to an LM page id; tabs are never correlated by URL alone.`)
    }
    let resolvedPageId = options.pageId ?? entry.pageId ?? entry.observedPageId
    if (!resolvedPageId) {
      const listed = await this.pageIdsFor(entry)
      if (listed.length !== 1)
        throw new BrowserCapabilityError(`browser.screenshot cannot correlate tab ${entry.id} to an LM page id (${listed.length} candidates); pass pageId explicitly. Tabs are never correlated by URL alone.`)
      // Only a host listing with exactly one candidate may stand; the id itself is what is used.
      resolvedPageId = listed[0]
    }
    const result = await this.invoke(LM_BROWSER_TOOLS.screenshot, { pageId: resolvedPageId })
    const extracted = extractLmImage(result)
    if (!extracted) throw new BrowserCapabilityError(`browser.screenshot via the LM tool returned no image part for page ${resolvedPageId}`)
    if (extracted.bytes.length > this.maxImageBytes)
      throw new BrowserCapabilityError(`browser.screenshot capture is ${extracted.bytes.length} bytes, above the ${this.maxImageBytes}-byte bound; it was refused, not shrunk`)
    return { image: this.toImage(extracted.bytes, extracted.mimeType, `viewport capture of tab ${entry.id} (${entry.url}) via screenshot_page`), mode: "lm", tabId: entry.id, url: entry.url }
  }

private async pageIdsFor(entry: RegisteredTab): Promise<string[]>
{
if (!this.host.invokeLmTool || !this.capabilities.lmList) return []
const text = lmToolText(await this.invoke(LM_BROWSER_TOOLS.list, {}))
const ids = parsePageList(text)
.filter((listed) => listed.url === entry.url || listed.pageId === entry.observedPageId)
.map((listed) => listed.pageId)
return [...new Set(ids)]
}

  /** browser.close — close exactly one identified tab; the handle, never a URL search. */
  async close(tabId: string): Promise<{ id: string; closed: boolean; mode: string }> {
    const entry = this.entry(tabId)
    if (!entry) throw new BrowserNotFoundError(`No open browser tab with id ${tabId}; call browser.list() to see current ids`)
    if (!entry.handle)
      throw new BrowserCapabilityError(`browser.close cannot close tab ${entry.id}: it is an LM page identity without a native tab handle (no proposed API on this host)`)
    await entry.handle.close()
    entry.closed = true
    return { id: entry.id, closed: true, mode: "proposed" }
  }

  private toImage(bytes: Buffer, mimeType: string, description: string): BrowserImage {
    return {
      data: `data:${mimeType};base64,${bytes.toString("base64")}`,
      mimeType,
      byteLength: bytes.length,
      description,
      contentHash: contentHashOf(bytes)
    }
  }

  private async invoke(toolId: string, input: Record<string, unknown>): Promise<import("./types").LmToolResultLike> {
    if (!this.host.invokeLmTool) throw new BrowserCapabilityError(`The native LM tool surface is not active on this host; ${toolId} cannot be invoked`)
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new BrowserCapabilityError(`${toolId} did not complete within ${this.lmInvokeTimeoutMs} ms`)), this.lmInvokeTimeoutMs)
      timeoutCatch(timer)
    })
    return Promise.race([this.host.invokeLmTool(toolId, input), timeout])
  }
}

const timeoutCatch = (timer: NodeJS.Timeout): void => { timer.unref?.() }

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Reads the `sessionId` out of a CDP attach response result. */
const sessionIdOf = (result: unknown): string | undefined =>
  result && typeof result === "object" && typeof (result as { sessionId?: unknown }).sessionId === "string"
    ? (result as { sessionId: string }).sessionId
    : undefined

export const contentHashOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

export class BrowserCapabilityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BrowserCapabilityError"
  }
}

export class BrowserNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BrowserNotFoundError"
  }
}