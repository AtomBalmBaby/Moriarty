/**
 * The native integrated browser adapter and its hierarchical `browser` tool against a
 * fake host surface: tab discovery including manually opened tabs, stable Moriarty-issued
 * identities across navigation and refresh, duplicate-URL opening without replacement,
 * CDP refresh and screenshot capture with real byte semantics, LM-tool fallback with
 * CDP refresh and screenshot capture over the actual multiplexed protocol — page verbs are
 * routed on the attached page session and the root session rejects them — LM-tool fallback with
 * graceful degradation, and dispatch through the real workspace tool path.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { randomUUID } from "node:crypto"
import { test } from "node:test"

import { BrowserCapabilityError, BrowserNotFoundError, NativeBrowserAdapter } from "../../extension/browser/adapter"
import { browserTool } from "../../extension/browser/tool"
import type { BrowserCDPSessionLike, BrowserTabLike, BrowserTabShowOptions, NativeBrowserHost } from "../../extension/browser/types"
import { workspaceTools } from "../../extension/tools/workspace"

/** Raw bytes standing in for a captured screenshot. */
const CAPTURE_BYTES = Buffer.from("fake-viewport-capture-bytes")
const CAPTURE_BASE64 = CAPTURE_BYTES.toString("base64")

/**
 * A fake that models the actual multiplexed CDP protocol of the proposed API: the session
 * returned by `startCDPSession()` is the browser/root-level stream. Page-scoped verbs sent
 * to the root session (no `sessionId` in the envelope) are rejected with -32601 — the exact
 * live defect this correction fixes. The attach handshake is served at the correct levels,
 * and a `flatten: true` attachment yields the page session id every `Page.*` command must
 * carry. `handshakeUnsupported` models an older auto-routing proxy where the handshake
 * fails and page commands are served implicitly instead.
 */
class FakeCdpSession implements BrowserCDPSessionLike {
  readonly sent: Array<{ id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }> = []
  readonly browserSessionId = "browser-session-1"
  readonly pageSessionId = "page-session-1"
  readonly pageTargetId = "page-target-1"
  closed = false
  private readonly listeners: Array<(message: unknown) => void> = []
  constructor(private readonly tab: FakeTab, private readonly unsupportedCapture = false, private readonly handshakeUnsupported = false) {}
  async sendMessage(message: unknown): Promise<void> {
    const record = message as { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }
    if (this.closed) throw new Error("CDP session is closed")
    this.sent.push(record)
    queueMicrotask(() => this.respond(record))
  }
  onDidReceiveMessage(listener: (message: unknown) => void): { dispose(): void } {
    this.listeners.push(listener)
    return { dispose: () => { const index = this.listeners.indexOf(listener); if (index >= 0) this.listeners.splice(index, 1) } }
  }
  async close(): Promise<void> { this.closed = true }
  private respond(record: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }): void {
    const method = record.method ?? ""
    const atRoot = record.sessionId === undefined
    if (method === "Target.attachToBrowserTarget") {
      if (this.handshakeUnsupported || !atRoot) return this.reject(record.id, -32601, `Method not found: ${method}`)
      return this.resolve(record.id, { sessionId: this.browserSessionId })
    }
    if (method === "Target.getTargets") {
      if (record.sessionId !== this.browserSessionId) return this.reject(record.id, -32602, "Session not found: target queries belong to the browser session")
      return this.resolve(record.id, { targetInfos: [{ targetId: this.pageTargetId, type: "page", url: this.tab.url }] })
    }
    if (method === "Target.attachToTarget") {
      if (record.sessionId !== this.browserSessionId) return this.reject(record.id, -32602, "Session not found")
      return this.resolve(record.id, { sessionId: this.pageSessionId })
    }
    if (method.startsWith("Page.")) {
      // The protocol fact the previous fake missed: page verbs on the root session are
      // rejected. An older auto-routing proxy serves them implicitly instead.
      if (atRoot && !this.handshakeUnsupported)
        return this.reject(record.id, -32601, `Method not found: ${method} at the browser/root session; page commands require an attached page session`)
      if (!atRoot && record.sessionId !== this.pageSessionId)
        return this.reject(record.id, -32602, "Session not found")
      if (method === "Page.enable") return this.resolve(record.id, {})
      if (method === "Page.reload") { this.tab.navigations++; return this.resolve(record.id, {}) }
      if (method === "Page.captureScreenshot")
        return this.unsupportedCapture
          ? this.reject(record.id, -32601, "Method not found: Page.captureScreenshot")
          : this.resolve(record.id, { data: CAPTURE_BASE64 })
      return this.reject(record.id, -32601, `Method not found: ${method}`)
    }
    return this.reject(record.id, -32601, `Method not found: ${method}`)
  }
  private resolve(id: number | undefined, result: unknown): void {
    this.deliver(id === undefined ? { result } : { id, result })
  }
  private reject(id: number | undefined, code: number, message: string): void {
    this.deliver(id === undefined ? { error: { code, message } } : { id, error: { code, message } })
  }
  private deliver(message: unknown): void {
    for (const listener of [...this.listeners]) listener(message)
  }
}

class FakeTab implements BrowserTabLike {
  navigations = 0
  closed = false
  /** Every session this tab has handed out, so tests can inspect routing and cleanup. */
  readonly sessions: FakeCdpSession[] = []
  constructor(private readonly host: FakeHost, public url: string, public title = "fake tab") {}
  async close(): Promise<void> {
    this.closed = true
    for (const listener of this.host.closeListeners) listener(this)
  }
  async startCDPSession(): Promise<BrowserCDPSessionLike | undefined> {
    if (!this.host.cdpAvailable) return undefined
    const session = new FakeCdpSession(this, this.host.cdpScreenshotUnsupported, this.host.cdpHandshakeUnsupported)
    this.sessions.push(session)
    return session
  }
}

class FakeHost {
  readonly tabs: FakeTab[] = []
  readonly closeListeners: Array<(tab: FakeTab) => void> = []
  readonly lmCalls: Array<{ tool: string; input: Record<string, unknown> }> = []
  /** LM page identities the host lists, pageId -> url. */
  readonly lmPages = new Map<string, string>()
  cdpAvailable = true
  cdpScreenshotUnsupported = false
  cdpHandshakeUnsupported = false
  openOptions: Array<BrowserTabShowOptions | undefined> = []

  /** The tabs this window would list right now, including any opened after construction. */
  liveTabs(): readonly BrowserTabLike[]
{
return this.tabs.filter((tab) => !tab.closed)
}


  async openBrowserTab(url: string, options?: BrowserTabShowOptions): Promise<BrowserTabLike> {
    this.openOptions.push(options)
    const tab = new FakeTab(this, url)
    this.tabs.push(tab)
    return tab
  }

  async invokeLmTool(toolId: string, input: Record<string, unknown>): Promise<{ parts: Array<{ value?: unknown; mimeType?: string }> }> {
    this.lmCalls.push({ tool: toolId, input })
    if (toolId === "screenshot_page") return { parts: [{ value: new Uint8Array(CAPTURE_BYTES), mimeType: "image/jpeg" }] }
    if (toolId === "open_browser_page") {
      const pageId = randomUUID()
      this.lmPages.set(pageId, String(input.url ?? ""))
      return { parts: [{ value: `Opened page. Page ID: ${pageId}` }] }
    }
    if (toolId === "list_browser_pages")
      return { parts: [{ value: [...this.lmPages].map(([id, url]) => `Page ID: ${id} (${url})`).join("\n") }] }
    return { parts: [] }
  }

  /** The host surface with the proposed API. */
  asHost(): NativeBrowserHost
{
const host = this
return {
product: "fake",
version: "0.0.0",
// A live getter, as the real host exposes it: tabs added after construction are seen.
get browserTabs(): readonly BrowserTabLike[] { return host.liveTabs() },
      openBrowserTab: (url, options) => this.openBrowserTab(url, options),
      onDidCloseBrowserTab: (listener) => { this.closeListeners.push(listener as (tab: FakeTab) => void); return { dispose: () => undefined } },
      lmToolIds: ["list_browser_pages", "open_browser_page", "screenshot_page"],
      invokeLmTool: (toolId, input) => this.invokeLmTool(toolId, input)
    }
  }

  /** The host surface without the proposed API: LM tools only. */
  asLmOnlyHost(): NativeBrowserHost {
    return {
      product: "fake",
      version: "0.0.0",
      browserTabs: [],
      lmToolIds: ["list_browser_pages", "open_browser_page", "screenshot_page"],
      invokeLmTool: (toolId, input) => this.invokeLmTool(toolId, input)
    }
  }

  /** The host surface with nothing. */
  asEmptyHost(): NativeBrowserHost {
    return { product: "fake", version: "0.0.0", browserTabs: [], lmToolIds: [] }
  }
}

const scratchRoot = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-browser-"))

test("capability discovery distinguishes the proposed API, LM-only and empty hosts", () => {
  const host = new FakeHost()
  const full = new NativeBrowserAdapter(host.asHost())
  assert.strictEqual(full.capabilities.proposedApi, true)
  assert.strictEqual(full.capabilities.canRefresh, true)
  assert.strictEqual(full.capabilities.canClose, true)
  assert.strictEqual(full.capabilities.canScreenshot, true)

  const lmOnly = new NativeBrowserAdapter(host.asLmOnlyHost())
  assert.strictEqual(lmOnly.capabilities.proposedApi, false)
  assert.strictEqual(lmOnly.capabilities.canList, true)
  assert.strictEqual(lmOnly.capabilities.canOpen, true)
  assert.strictEqual(lmOnly.capabilities.canScreenshot, true)
  assert.strictEqual(lmOnly.capabilities.canRefresh, false, "refresh needs a CDP session on a handle; the reload command contract is unverified")
  assert.strictEqual(lmOnly.capabilities.canClose, false, "no native tab handle exists without the proposed API")

  const empty = new NativeBrowserAdapter(host.asEmptyHost())
  for (const capability of [empty.capabilities.canList, empty.capabilities.canOpen, empty.capabilities.canRefresh, empty.capabilities.canScreenshot, empty.capabilities.canClose])
    assert.strictEqual(capability, false)
})

test("browser.list discovers manually opened tabs and keeps Moriarty identities stable across navigation", async () => {
  const host = new FakeHost()
  // The user opened two tabs manually, before any Moriarty operation.
  host.tabs.push(new FakeTab(host, "https://dashboard.example.test/"))
  host.tabs.push(new FakeTab(host, "https://other.example.test/"))
  const adapter = new NativeBrowserAdapter(host.asHost())

  const listed = await adapter.list()
  assert.strictEqual(listed.tabs.length, 2)
  const [first] = listed.tabs
  assert.match(first.id, /^bt-\d+$/)

  // Navigation updates the url on the same handle; the id does not change.
  const tab = host.tabs[0]
  tab.url = "https://dashboard.example.test/after-login"
  const again = await adapter.list()
  const same = again.tabs.find((entry) => entry.id === first.id)
  assert.ok(same)
  assert.strictEqual(same.url, "https://dashboard.example.test/after-login")
  assert.strictEqual(same.id, first.id)
})

test("browser.open never replaces an existing tab; duplicate URLs yield two distinct tabs", async () => {
  const host = new FakeHost()
  const url = "https://dashboard.example.test/"
  host.tabs.push(new FakeTab(host, url))
  const adapter = new NativeBrowserAdapter(host.asHost())

  const opened = await adapter.open(url)
  assert.strictEqual(host.tabs.length, 2, "opening added a new tab instead of displacing the user's")
  assert.notStrictEqual(opened.id, "bt-1")
  const second = await adapter.open(url)
  assert.strictEqual(host.tabs.length, 3)
  assert.notStrictEqual(second.id, opened.id)
  assert.notStrictEqual(second.id, "bt-1")
  // Focus is not stolen by default.
  assert.strictEqual(host.openOptions.at(-1)?.preserveFocus, true)
})

test("browser.refresh reloads the exact tab through CDP and keeps its identity", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://dashboard.example.test/"))
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id

  const refreshed = await adapter.refresh(tabId, 0)
  assert.strictEqual(refreshed.responded, true)
  assert.strictEqual(host.tabs[0].navigations, 1)
  assert.strictEqual(refreshed.id, tabId)

  // Routing fidelity: the handshake runs at the correct levels, the page verb carries
  // the attached page session id, and the session is closed after the operation.
  const session = host.tabs[0].sessions[0]
  assert.ok(session)
  const handshake = session.sent.filter((entry) => entry.method?.startsWith("Target."))
  assert.deepStrictEqual(handshake.map((entry) => entry.method), ["Target.attachToBrowserTarget", "Target.getTargets", "Target.attachToTarget"])
  assert.strictEqual(handshake[0].sessionId, undefined, "attachToBrowserTarget is a root-level command")
  assert.strictEqual(handshake[1].sessionId, session.browserSessionId, "target discovery is scoped to this tab's browser session")
  assert.strictEqual(handshake[2].sessionId, session.browserSessionId)
  assert.strictEqual(handshake[2].params?.flatten, true, "flattened attachment yields the page session on the same stream")
  const reload = session.sent.find((entry) => entry.method === "Page.reload")
  assert.strictEqual(reload?.sessionId, session.pageSessionId, "Page.reload is routed on the attached page session, never the root session")
  assert.strictEqual(session.closed, true, "the session is closed after the operation")

  await assert.rejects(adapter.refresh("bt-999"), BrowserNotFoundError)
})

test("browser.screenshot captures real image bytes with a stable content hash", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://dashboard.example.test/"))
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()

  const captured = await adapter.screenshot(listed.tabs[0].id)
  assert.strictEqual(captured.mode, "cdp")
  assert.strictEqual(captured.image.mimeType, "image/png")
  assert.strictEqual(captured.image.byteLength, CAPTURE_BYTES.length)
  assert.strictEqual(captured.image.data, `data:image/png;base64,${CAPTURE_BASE64}`)
  assert.match(captured.image.contentHash, /^[0-9a-f]{64}$/)

  const again = await adapter.screenshot(listed.tabs[0].id)
  assert.strictEqual(again.image.contentHash, captured.image.contentHash, "the same capture addresses the same content")
  const session = host.tabs[0].sessions[0]
  const capture = session.sent.find((entry) => entry.method === "Page.captureScreenshot")
  assert.strictEqual(capture?.sessionId, session.pageSessionId, "capture is routed on the attached page session, never the root session")
})

test("the multiplexed protocol rejects page commands sent to the root session", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://routing.example.test/"))
  const tab = host.tabs[0]
  const session = await tab.startCDPSession()
  assert.ok(session)
  // The exact live defect: a page verb sent to the root/browser-level session.
  const response = await new Promise<{ id?: number; error?: { code?: number; message?: string } }>((resolve) => {
    const subscription = session.onDidReceiveMessage!((message) => {
      const record = message as { id?: number; error?: { code?: number } }
      if (record.id === 1) { subscription.dispose(); resolve(record) }
    })
    void session.sendMessage({ id: 1, method: "Page.captureScreenshot", params: { format: "png" } })
  })
  assert.strictEqual(response.error?.code, -32601)
  assert.match(response.error?.message ?? "", /root session|page session/)

  // The adapter never does this: after the handshake every Page verb it sends carries
  // the attached page session id.
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const captured = await adapter.screenshot(listed.tabs[0].id)
  assert.strictEqual(captured.mode, "cdp")
  const used = tab.sessions.at(-1)!
  assert.ok(used !== session, "the adapter establishes its own session rather than reusing an unbootstrapped one")
  assert.ok(used.sent.every((entry) => !entry.method?.startsWith("Page.") || entry.sessionId === used.pageSessionId),
    "every Page verb the adapter sends is scoped to the attached page session, never the root session")
})

test("a proxy without the attach handshake falls back to implicit routing", async () => {
  const host = new FakeHost()
  host.cdpHandshakeUnsupported = true
  host.tabs.push(new FakeTab(host, "https://implicit.example.test/"))
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()

  const refreshed = await adapter.refresh(listed.tabs[0].id, 0)
  assert.strictEqual(refreshed.responded, true)
  const session = host.tabs[0].sessions[0]
  const reload = session.sent.find((entry) => entry.method === "Page.reload")
  assert.strictEqual(reload?.sessionId, undefined, "implicit routing carries no sessionId on an auto-routing proxy")
  // The handshake was attempted once and refused; no page session was invented.
  assert.strictEqual(session.sent.filter((entry) => entry.method?.startsWith("Target.")).length, 1)
  assert.strictEqual(session.sent[0].method, "Target.attachToBrowserTarget")
})

test("CDP sessions are invalidated once an operation closes them", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://invalidate.example.test/"))
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  await adapter.refresh(listed.tabs[0].id, 0)
  await adapter.refresh(listed.tabs[0].id, 0)
  const sessions = host.tabs[0].sessions
  assert.strictEqual(sessions.length, 2, "each operation establishes and closes its own session")
  assert.ok(sessions.every((session) => session.closed))
  await assert.rejects(sessions[0].sendMessage({ id: 99, method: "Page.reload" }), /closed/,
    "a closed session rejects further sends instead of silently routing them")
})

test("screenshot falls through to the LM tool when CDP capture is unsupported; refresh stays independent", async () => {
  const host = new FakeHost()
  // The host serves a CDP session but rejects the capture verb even on the attached
  // page session; the LM fallthrough covers hosts that genuinely lack it.
  host.cdpScreenshotUnsupported = true
  host.tabs.push(new FakeTab(host, "https://dashboard.example.test/"))
  // The LM side lists exactly one page for this url, so the fallthrough has an unambiguous id.
  host.lmPages.set(randomUUID(), "https://dashboard.example.test/")
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id

  // Page.reload is served independently of the unsupported capture verb: refresh still works.
  const refreshed = await adapter.refresh(tabId, 0)
  assert.strictEqual(refreshed.responded, true)
  assert.strictEqual(host.tabs[0].navigations, 1)

  // Screenshot does NOT throw on -32601; it falls through to the LM screenshot tool.
  const captured = await adapter.screenshot(tabId)
  assert.strictEqual(captured.mode, "lm")
  assert.strictEqual(captured.image.mimeType, "image/jpeg")
  const shot = host.lmCalls.find((entry) => entry.tool === "screenshot_page")
  assert.ok(shot, "the LM screenshot tool was invoked after the CDP verb was unsupported")
  assert.strictEqual(typeof shot.input.pageId, "string")
})
test("capabilities are re-probed: an LM screenshot tool that registers after construction is used", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://dashboard.example.test/"))
  // The host rejects the capture verb even on the attached page session, and
  // screenshot_page is not yet in vscode.lm.tools when the adapter is constructed.
  host.cdpScreenshotUnsupported = true
  let toolIds: string[] = ["list_browser_pages", "open_browser_page"]
  const surface: NativeBrowserHost = {
    product: "fake",
    version: "0.0.0",
    get browserTabs(): readonly BrowserTabLike[] { return host.liveTabs() },
    openBrowserTab: (url, options) => host.openBrowserTab(url, options),
    onDidCloseBrowserTab: (listener) => { host.closeListeners.push(listener as (tab: FakeTab) => void); return { dispose: () => undefined } },
    get lmToolIds(): readonly string[] { return toolIds },
    invokeLmTool: (toolId, input) => host.invokeLmTool(toolId, input)
  }
  const adapter = new NativeBrowserAdapter(surface)
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  // While the LM tool is genuinely absent and the CDP verb unsupported, it refuses cleanly.
  await assert.rejects(adapter.screenshot(tabId), (error: unknown) =>
    error instanceof BrowserCapabilityError && /no available capture surface/.test(error.message))

  // The workbench browser tool set now registers screenshot_page. Capabilities are
  // re-probed on access, so the next screenshot falls through to the LM tool instead of
  // staying frozen out — the unsupported-capture / late-registration case.
  toolIds = [...toolIds, "screenshot_page"]
  host.lmPages.set(randomUUID(), "https://dashboard.example.test/")
  const captured = await adapter.screenshot(tabId)
  assert.strictEqual(captured.mode, "lm")
  const shot = host.lmCalls.find((entry) => entry.tool === "screenshot_page")
  assert.ok(shot, "the lazily-registered screenshot_page tool was invoked")
})

test("LM-only host: screenshot uses the page identity, and ambiguous correlation is refused", async () => {
  const host = new FakeHost()
  const adapter = new NativeBrowserAdapter(host.asLmOnlyHost())
  const opened = await adapter.open("https://dashboard.example.test/")
  assert.strictEqual(opened.mode, "lm")

  const captured = await adapter.screenshot(opened.id)
  assert.strictEqual(captured.mode, "lm")
  assert.strictEqual(captured.image.mimeType, "image/jpeg")
  const call = host.lmCalls.find((entry) => entry.tool === "screenshot_page")
  assert.ok(call)
  assert.strictEqual(typeof call.input.pageId, "string")

  // A tab whose handle offers no CDP session and whose page id cannot be established
  // unambiguously is refused, never guessed from URL alone.
  const host2 = new FakeHost()
  host2.cdpAvailable = false
  const adapter2 = new NativeBrowserAdapter(host2.asHost())
  host2.tabs.push(new FakeTab(host2, "https://ambiguous.example.test/"))
  host2.lmPages.set(randomUUID(), "https://ambiguous.example.test/")
  host2.lmPages.set(randomUUID(), "https://ambiguous.example.test/")
  const listed = await adapter2.list()
  await assert.rejects(adapter2.screenshot(listed.tabs[0].id), (error: unknown) =>
    error instanceof BrowserCapabilityError && /correlate/.test(error.message))
})

test("browser.close closes the exact tab; stale identities fail cleanly", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://dashboard.example.test/"))
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()

  const closed = await adapter.close(listed.tabs[0].id)
  assert.strictEqual(closed.closed, true)
  assert.strictEqual(host.tabs[0].closed, true)
  const after = await adapter.list()
  assert.strictEqual(after.tabs.length, 0)
  await assert.rejects(adapter.screenshot(listed.tabs[0].id), BrowserNotFoundError)
})

test("the browser tool dispatches through the workspace path with hierarchical conventions", async () => {
  const root = scratchRoot()
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://dashboard.example.test/"))
  const adapter = new NativeBrowserAdapter(host.asHost())
  const tool = browserTool(adapter, { approve: async () => true })

  const tools = workspaceTools(root, [], { browser: tool })
  const offered = tools.tools.find((entry) => entry.name === "browser")
  assert.ok(offered, "the browser tool is offered when the host has a capability")

  const listed = await offered.run({ operation: "list" })
  const listedBody = JSON.parse(listed.output)
  assert.strictEqual(listedBody.ok, true)
  assert.strictEqual(listedBody.resultType, "browser_tabs")
  assert.strictEqual(listedBody.result.tabs.length, 1)

  // Hierarchical expression dispatch, through the existing registry and parser.
  const expression = await offered.run({ expression: "browser.list()" })
  assert.strictEqual(JSON.parse(expression.output).ok, true)
  const manual = await offered.run({ expression: "browser.screenshot.man()" })
  assert.strictEqual(JSON.parse(manual.output).result.found, true)
  const query = await offered.run({ expression: "browser.query()" })
  assert.strictEqual(JSON.parse(query.output).ok, true)

  // Screenshot: image evidence beside the text; the bytes never enter the output text.
  const shot = await offered.run({ operation: "screenshot", tabId: "bt-1" })
  assert.strictEqual(shot.failed, undefined)
  assert.ok(shot.images?.length === 1)
  assert.ok(!shot.output.includes("base64,"), "the output text carries metadata, never image bytes")
  const shotBody = JSON.parse(shot.output)
  assert.strictEqual(shotBody.resultType, "browser_image")
  assert.match(shotBody.result.contentHash, /^[0-9a-f]{64}$/)
  assert.strictEqual(shot.images[0].data, `data:image/png;base64,${CAPTURE_BASE64}`)

  // Mutations require approval wiring; reads need none.
  const readOnlyFor = offered.readOnlyFor
  assert.ok(readOnlyFor, "the browser tool answers per-call read-only status")
  assert.strictEqual(readOnlyFor({ operation: "list" }), true)
  assert.strictEqual(readOnlyFor({ operation: "screenshot" }), true)
  assert.strictEqual(readOnlyFor({ operation: "open" }), false)
  assert.strictEqual(readOnlyFor({ operation: "close" }), false)

  const unapproved = browserTool(adapter)
  const refused = await unapproved.run({ operation: "open", url: "https://dashboard.example.test/" })
  assert.strictEqual(refused.failed, true)
  assert.strictEqual(JSON.parse(refused.output).error.code, "APPROVAL_REQUIRED")
  const approved = await tool.run({ operation: "open", url: "https://dashboard.example.test/" })
  assert.strictEqual(JSON.parse(approved.output).ok, true)
})

test("a host without any browser capability degrades to a clean refusal, not a failure", async () => {
  const root = scratchRoot()
  const host = new FakeHost()
  const adapter = new NativeBrowserAdapter(host.asEmptyHost())
  const tool = browserTool(adapter)
  const result = await tool.run({ operation: "list" })
  assert.strictEqual(result.failed, true)
  assert.strictEqual(JSON.parse(result.output).error.code, "CAPABILITY_UNAVAILABLE")
})