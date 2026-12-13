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

import { BrowserArgumentError, BrowserCapabilityError, BrowserNotFoundError, NativeBrowserAdapter } from "../../extension/browser/adapter"
import { browserTool } from "../../extension/browser/tool"
import type { BrowserCDPSessionLike, BrowserModifier, BrowserTabLike, BrowserTabShowOptions, NativeBrowserHost } from "../../extension/browser/types"
import { imageSizeOf } from "../../extension/browser/types"
import { HIDDEN_DETAIL_KEYS, redactImplementationDetails } from "../../extension/browser/exposure"
import { elementResolveScript, inspectScript, type ElementPathStep } from "../../extension/browser/inspect"
import { workspaceTools } from "../../extension/tools/workspace"

/** A real PNG of the given pixel size, so a capture's dimensions are decoded from real
 *  bytes rather than assumed. Only the signature and IHDR chunk are needed to read it. */
const pngOf = (width: number, height: number): Buffer => {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const header = Buffer.alloc(21)
  header.writeUInt32BE(13, 0)
  header.write("IHDR", 4, "latin1")
  header.writeUInt32BE(width, 8)
  header.writeUInt32BE(height, 12)
  return Buffer.concat([signature, header])
}

/** The harmless local fixture page: buttons, a text field, a hover target, scrollable
 *  content and a drag target. A runtime verification loads it; the simulated protocol
 *  tests below assert dispatch, not rendering. */
const fixturePage = (): string => {
  const candidates = [
    path.resolve(__dirname, "../../../src/test/fixtures/native-browser-input-page.html"),
    path.resolve(__dirname, "../../src/test/fixtures/native-browser-input-page.html"),
    path.resolve(process.cwd(), "src/test/fixtures/native-browser-input-page.html")
  ]
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]
}

/** Raw bytes standing in for a captured screenshot: a real PNG at the host's default
 *  viewport, so the coordinate mapping is measured from real bytes. */
const CAPTURE_BYTES = pngOf(1280, 720)
const CAPTURE_BASE64 = CAPTURE_BYTES.toString("base64")
/** Facts one fake CDP session is built with, so a test models exactly one host behaviour. */
interface FakeCdpOptions {
  unsupportedCapture?: boolean
  handshakeUnsupported?: boolean
  /** The host rejects every `Input.*` verb: mouse, keyboard and text insertion. */
  unsupportedInput?: boolean
  /** Reject the Nth `mouseMoved` with a transport error, to exercise cleanup on failure. */
  failMouseMoveAt?: number
  /** Page.getLayoutMetrics answers without usable CSS dimensions: the live defect the
   *  Runtime.evaluate geometry fallback corrects. */
  unusableLayoutMetrics?: boolean
  /** The internal Runtime.evaluate handler: expression → the JSON payload the page answers. */
  evaluate?: (expression: string) => unknown
  /** The fake's CDP DOM pierce surface, when a test provides one. */
  domSurface?: FakeDomSurface
  /** The host applies this scaling factor to dispatched mouse coordinates, simulating an unstable
   *  host input surface. */
  coordinateScale?: number
}

/** The fake's CDP DOM pierce surface: the tree DOM.getDocument answers, and the nodes
 *  DOM.describeNode and DOM.getBoxModel answer for. */
interface FakeDomSurface {
  root: Record<string, unknown>
  nodes: Record<number, { localName: string; box: number[] }>
}

/**
 * A fake that models the actual multiplexed CDP protocol of the proposed API: the session
 * returned by `startCDPSession()` is the browser/root-level stream. Page-scoped verbs sent
 * to the root session (no `sessionId` in the envelope) are rejected with -32601 — the exact
 * live defect this correction fixes. The attach handshake is served at the correct levels,
 * and a `flatten: true` attachment yields the page session id every `Page.*`, `Input.*` and
 * `Emulation.*` command must carry. It also models the page's observable input state — the
 * held mouse button, the key down, the text received and the scroll offset — so sequencing
 * and cleanup are asserted against state, not merely against a recorded list.
 */
class FakeCdpSession implements BrowserCDPSessionLike {
  readonly sent: Array<{ id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }> = []
  readonly browserSessionId = "browser-session-1"
  readonly pageSessionId = "page-session-1"
  readonly pageTargetId = "page-target-1"
  closed = false
  /** Device-metrics emulation this session applies. It is per session here on purpose:
   *  whether emulation survives a closed session is a host property, and the adapter's
   *  recorded state is re-applied on each new session rather than assumed to persist. */
  emulation: { width: number; height: number; deviceScaleFactor: number } | undefined
  private mouseMoves = 0
  private readonly listeners: Array<(message: unknown) => void> = []
  constructor(private readonly tab: FakeTab, private readonly options: FakeCdpOptions = {}) {}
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
  /** Deliver a session event with no correlated id, as the real CDP stream does for events. */
  emitEvent(method: string, params: Record<string, unknown>): void {
    this.deliver({ method, params })
  }
  /** The CSS viewport this page reports: the emulation when one is applied, else the default. */
  private cssViewport(): { width: number; height: number; deviceScaleFactor: number } {
    return this.emulation ?? { width: 1280, height: 720, deviceScaleFactor: 1 }
  }
  private respond(record: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }): void {
    const method = record.method ?? ""
    const atRoot = record.sessionId === undefined
    if (method === "Target.attachToBrowserTarget") {
      if (this.options.handshakeUnsupported || !atRoot) return this.reject(record.id, -32601, `Method not found: ${method}`)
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
      if (atRoot && !this.options.handshakeUnsupported)
        return this.reject(record.id, -32601, `Method not found: ${method} at the browser/root session; page commands require an attached page session`)
      if (!atRoot && record.sessionId !== this.pageSessionId) return this.reject(record.id, -32602, "Session not found")
      if (method === "Page.enable") return this.resolve(record.id, {})
      if (method === "Page.reload") { this.tab.navigations++; return this.resolve(record.id, {}) }
      if (method === "Page.getLayoutMetrics") {
        const css = this.cssViewport()
        // The live defect: a successful protocol response without usable geometry.
        if (this.options.unusableLayoutMetrics)
          return this.resolve(record.id, {
            cssLayoutViewport: { x: 0, y: 0 },
            cssVisualViewport: { x: 0, y: this.tab.scrollY },
            layoutViewport: { x: 0, y: 0 },
            contentSize: { width: css.width, height: 2000 }
          })
        return this.resolve(record.id, {
          cssLayoutViewport: { x: 0, y: 0, width: css.width, height: css.height, scale: css.deviceScaleFactor },
          cssVisualViewport: { x: 0, y: this.tab.scrollY, width: css.width, height: css.height, scale: css.deviceScaleFactor },
          layoutViewport: { x: 0, y: 0, width: css.width, height: css.height, scale: 1 },
          contentSize: { width: css.width, height: 2000 }
        })
      }
      if (method === "Page.captureScreenshot") {
        if (this.options.unsupportedCapture) return this.reject(record.id, -32601, "Method not found: Page.captureScreenshot")
        const css = this.cssViewport()
        const pixels = pngOf(Math.round(css.width * css.deviceScaleFactor), Math.round(css.height * css.deviceScaleFactor))
        return this.resolve(record.id, { data: pixels.toString("base64") })
      }
      return this.reject(record.id, -32601, `Method not found: ${method}`)
    }
    if (method.startsWith("Input.") || method.startsWith("Emulation.")) {
      if (atRoot && !this.options.handshakeUnsupported)
        return this.reject(record.id, -32601, `Method not found: ${method} at the browser/root session; it requires an attached page session`)
      if (!atRoot && record.sessionId !== this.pageSessionId) return this.reject(record.id, -32602, "Session not found")
      if (this.options.unsupportedInput && method.startsWith("Input."))
        return this.reject(record.id, -32601, `Method not found: ${method}`)
      return this.input(record)
    }
    if (method.startsWith("Runtime.") || method.startsWith("Log.")) {
      if (atRoot && !this.options.handshakeUnsupported)
        return this.reject(record.id, -32601, `Method not found: ${method} at the browser/root session; it requires an attached page session`)
      if (!atRoot && record.sessionId !== this.pageSessionId) return this.reject(record.id, -32002, "Session not found")
      if (method === "Runtime.enable" || method === "Log.enable") return this.resolve(record.id, {})
      if (method === "Runtime.evaluate") {
        if (!this.options.evaluate) return this.reject(record.id, -32000, "No evaluation handler is configured for this fake")
        const payload = this.options.evaluate(String(record.params?.expression ?? ""))
        return this.resolve(record.id, { result: { type: "string", value: typeof payload === "string" ? payload : JSON.stringify(payload) } })
      }
      return this.reject(record.id, -32601, `Method not found: ${method}`)
    }
    if (method.startsWith("DOM.")) {
      if (atRoot && !this.options.handshakeUnsupported)
        return this.reject(record.id, -32601, `Method not found: ${method} at the browser/root session; it requires an attached page session`)
      if (!atRoot && record.sessionId !== this.pageSessionId) return this.reject(record.id, -32602, "Session not found")
      const surface = this.options.domSurface
      if (!surface) return this.reject(record.id, -32601, `Method not found: ${method}`)
      if (method === "DOM.getDocument") return this.resolve(record.id, { root: surface.root })
      if (method === "DOM.getBoxModel") {
        const node = surface.nodes[Number(record.params?.backendNodeId)]
        if (!node) return this.reject(record.id, -32000, "No node with id")
        return this.resolve(record.id, { model: { content: node.box } })
      }
      if (method === "DOM.describeNode") {
        const node = surface.nodes[Number(record.params?.backendNodeId)]
        if (!node) return this.reject(record.id, -32000, "Node not found")
        return this.resolve(record.id, { node: { nodeType: 1, localName: node.localName } })
      }
      return this.reject(record.id, -32601, `Method not found: ${method}`)
    }
    return this.reject(record.id, -32601, `Method not found: ${method}`)
  }
  /** Serve one input or emulation verb and update the page's observable state. */
  private input(record: { id?: number; method?: string; params?: Record<string, unknown> }): void {
    const method = record.method ?? ""
    const params = record.params ?? {}
    if (method === "Input.dispatchMouseEvent") {
      const type = String(params.type ?? "")
      if (type === "mouseMoved") {
        this.mouseMoves += 1
        if (this.options.failMouseMoveAt === this.mouseMoves)
          return this.reject(record.id, -32000, "transport error while moving the pointer")
        return this.resolve(record.id, {})
      }
      if (type === "mousePressed") { this.tab.heldButton = String(params.button ?? ""); const scale = this.options.coordinateScale ?? 1; this.tab.lastPointer = { x: Number(params.x) * scale, y: Number(params.y) * scale }; return this.resolve(record.id, {}) }
      if (type === "mouseReleased") { this.tab.heldButton = undefined; return this.resolve(record.id, {}) }
      if (type === "mouseWheel") { this.tab.scrollY += Number(params.deltaY ?? 0); return this.resolve(record.id, {}) }
      return this.resolve(record.id, {})
    }
    if (method === "Input.dispatchKeyEvent") {
      const type = String(params.type ?? "")
      if (type === "keyDown") {
        this.tab.heldKey = String(params.key ?? "")
        if (typeof params.text === "string") this.tab.typed.push(params.text)
        return this.resolve(record.id, {})
      }
      if (type === "keyUp") { this.tab.heldKey = undefined; return this.resolve(record.id, {}) }
      return this.resolve(record.id, {})
    }
    if (method === "Input.insertText") { this.tab.typed.push(String(params.text ?? "")); return this.resolve(record.id, {}) }
    if (method === "Emulation.setDeviceMetricsOverride") {
      this.emulation = { width: Number(params.width), height: Number(params.height), deviceScaleFactor: Number(params.deviceScaleFactor ?? 1) }
      return this.resolve(record.id, {})
    }
    if (method === "Emulation.clearDeviceMetricsOverride") { this.emulation = undefined; return this.resolve(record.id, {}) }
    if (method === "Emulation.getDeviceMetricsOverride") {
      if (!this.emulation) return this.reject(record.id, -32000, "No device metrics override is active")
      return this.resolve(record.id, this.emulation)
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
  /** Page-level input state: it survives across sessions, as the real page does. */
  heldButton: string | undefined
  heldKey: string | undefined
  readonly typed: string[] = []
  scrollY = 0
  /** The last pointer position this page received, so a telemetry read-back can echo it. */
  lastPointer?: { x: number; y: number }
  /** Every session this tab has handed out, so tests can inspect routing and cleanup. */
  readonly sessions: FakeCdpSession[] = []
  constructor(private readonly host: FakeHost, public url: string, public title = "fake tab") {}
  async close(): Promise<void> {
    this.closed = true
    for (const listener of this.host.closeListeners) listener(this)
  }
  async startCDPSession(): Promise<BrowserCDPSessionLike | undefined> {
    if (!this.host.cdpAvailable) return undefined
    const session = new FakeCdpSession(this, { unsupportedCapture: this.host.cdpScreenshotUnsupported, handshakeUnsupported: this.host.cdpHandshakeUnsupported, unsupportedInput: this.host.cdpInputUnsupported, failMouseMoveAt: this.host.failMouseMoveAt, unusableLayoutMetrics: this.host.unusableLayoutMetrics, evaluate: this.host.evaluate, domSurface: this.host.domSurface, coordinateScale: this.host.coordinateScale })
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
  /** The host rejects every Input verb: mouse, keyboard and text insertion. */
  cdpInputUnsupported = false
  /** Reject the Nth mouseMoved of any session, to exercise input cleanup on failure. */
  failMouseMoveAt = 0
  /** Page.getLayoutMetrics answers without usable CSS dimensions. */
  unusableLayoutMetrics = false
  /** The internal Runtime.evaluate handler the fake page answers with. */
  evaluate?: (expression: string) => unknown
  /** The fake's CDP DOM pierce surface, when a test provides one. */
  domSurface?: FakeDomSurface
  /** The scaling factor this host applies to dispatched mouse coordinates, simulating an unstable
   *  host input surface (e.g. the x1.2 state that survived reload and reset). */
  coordinateScale = 1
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
    if (toolId === "screenshot_page") return { parts: [{ value: new Uint8Array(CAPTURE_BYTES), mimeType: "image/png" }] }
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
  asHost(): NativeBrowserHost {
    const liveTabs = (): readonly BrowserTabLike[] => this.liveTabs()
    return {
      product: "fake",
      version: "0.0.0",
      // A live getter, as the real host exposes it: tabs added after construction are seen.
      get browserTabs(): readonly BrowserTabLike[] { return liveTabs() },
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
  assert.strictEqual(captured.image.mimeType, "image/png")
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
  assert.strictEqual(captured.image.mimeType, "image/png")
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

/** The fixture page as the URL a tab is opened at. */
const fixtureUrl = (): string => `file://${fixturePage()}`

/** A host with the fixture tab already open, plus the adapter that discovered it. */
const withFixtureTab = async (options: { failMouseMoveAt?: number; maxTypeChars?: number } = {}): Promise<{ host: FakeHost; adapter: NativeBrowserAdapter; tabId: string; tab: FakeTab }> => {
  const host = new FakeHost()
  host.failMouseMoveAt = options.failMouseMoveAt ?? 0
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  const adapter = new NativeBrowserAdapter(host.asHost(), { maxTypeChars: options.maxTypeChars })
  const listed = await adapter.list()
  return { host, adapter, tabId: listed.tabs[0].id, tab }
}

/** The mouse events one session dispatched, in order. */
const mouseOf = (session: FakeCdpSession): Array<Record<string, unknown>> =>
  session.sent.filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => (entry.params ?? {}) as Record<string, unknown>)

/** The keyboard events one session dispatched, in order. */
const keysOf = (session: FakeCdpSession): Array<Record<string, unknown>> =>
  session.sent.filter((entry) => entry.method === "Input.dispatchKeyEvent").map((entry) => (entry.params ?? {}) as Record<string, unknown>)

test("browser.click dispatches one press/release pair at CSS viewport coordinates on the identified tab", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  const result = await adapter.click(tabId, { x: 320, y: 240 })
  assert.strictEqual(result.mode, "cdp")
  assert.deepStrictEqual(result.events, ["mouseMoved", "mousePressed", "mouseReleased"])
  const session = tab.sessions[0]
  const mouse = mouseOf(session)
  assert.deepStrictEqual(mouse.map((params) => params.type), ["mouseMoved", "mousePressed", "mouseReleased"])
  assert.strictEqual(mouse[1].clickCount, 1)
  assert.strictEqual(mouse[1].button, "left")
  assert.strictEqual(mouse[1].buttons, 1, "the press carries the left button bit")
  const pressed = session.sent.find((entry) => entry.method === "Input.dispatchMouseEvent" && (entry.params as { type?: string }).type === "mousePressed")!
  const released = session.sent.filter((entry) => entry.method === "Input.dispatchMouseEvent" && (entry.params as { type?: string }).type === "mouseReleased").at(-1)!
  assert.strictEqual(pressed.sessionId, session.pageSessionId, "the click is routed on the attached page session, never the root session")
  assert.strictEqual(released.sessionId, session.pageSessionId)
  assert.strictEqual(tab.heldButton, undefined, "the page holds no button after the click")
  assert.strictEqual(session.closed, true, "the session is closed after the operation")
})

test("a double click carries an incrementing clickCount on every pair", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  const result = await adapter.click(tabId, { x: 100, y: 100, clickCount: 2 })
  assert.strictEqual(result.clickCount, 2)
  const session = tab.sessions[0]
  const mouse = mouseOf(session)
  assert.deepStrictEqual(mouse.filter((params) => params.type === "mousePressed").map((params) => params.clickCount), [1, 2])
  assert.deepStrictEqual(mouse.filter((params) => params.type === "mouseReleased").map((params) => params.clickCount), [1, 2])
  assert.strictEqual(tab.heldButton, undefined)
})

test("click carries the button and modifier bitmasks", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  // The Ctrl spelling is accepted at the boundary and resolves to the CDP Control modifier.
  const result = await adapter.click(tabId, { x: 10, y: 10, button: "right", modifiers: ["Ctrl"] as unknown as BrowserModifier[] })
  assert.strictEqual(result.button, "right")
  assert.deepStrictEqual(result.modifiers, ["Control"], "the Ctrl spelling resolves to the CDP Control modifier")
  const press = mouseOf(tab.sessions[0]).find((params) => params.type === "mousePressed")!
  assert.strictEqual(press.button, "right")
  assert.strictEqual(press.buttons, 2, "the right button bit")
  assert.strictEqual(press.modifiers, 2, "the Control modifier bit")
})

test("move hovers without pressing a button", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  const result = await adapter.move(tabId, { x: 320, y: 240 })
  assert.deepStrictEqual(result.events, ["mouseMoved"])
  const session = tab.sessions[0]
  assert.strictEqual(mouseOf(session).filter((params) => params.type === "mousePressed").length, 0, "a hover presses nothing")
  assert.strictEqual(tab.heldButton, undefined)
  assert.strictEqual(tab.sessions[0].sent.find((entry) => entry.method === "Input.dispatchMouseEvent")?.sessionId, session.pageSessionId)
})

test("scroll wheels at the measured viewport centre, or at a supplied point", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  const measured = await adapter.scroll(tabId, { deltaY: 600 })
  assert.strictEqual(measured.scrollPointSource, "measured", "the point was measured, not assumed")
  assert.strictEqual(measured.x, 640, "the centre of the 1280-wide default viewport")
  assert.strictEqual(measured.y, 360)
  assert.strictEqual(tab.scrollY, 600, "the wheel moved the page")
  const wheel = mouseOf(tab.sessions[0])[0]
  assert.strictEqual(wheel.type, "mouseWheel")
  assert.strictEqual(wheel.deltaY, 600)
  assert.strictEqual(wheel.deltaX, 0)
  const pointed = await adapter.scroll(tabId, { x: 100, y: 100, deltaX: -50, deltaY: -200 })
  assert.strictEqual(pointed.scrollPointSource, "caller")
  assert.strictEqual(tab.scrollY, 400, "the page-level scroll offset persists across sessions")
  await assert.rejects(adapter.scroll(tabId, {}), (error: unknown) =>
    error instanceof BrowserArgumentError && /non-zero/.test(error.message))
})

test("drag presses, interpolates and releases; a failed sequence still releases the button", async () => {
  const completed = await withFixtureTab()
  const done = await completed.adapter.drag(completed.tabId, { fromX: 100, fromY: 200, toX: 400, toY: 200, steps: 5 })
  const session = completed.tab.sessions[0]
  const moves = mouseOf(session).filter((params) => params.type === "mouseMoved").map((params) => params.x)
  assert.deepStrictEqual(moves, [100, 160, 220, 280, 340, 400], "the pointer interpolates between the endpoints")
  assert.deepStrictEqual(mouseOf(session).map((params) => params.type).slice(-1), ["mouseReleased"])
  const release = mouseOf(session).at(-1)!
  assert.strictEqual(release.x, 400, "the release happens at the endpoint")
  assert.strictEqual(release.buttons, 0)
  assert.strictEqual(completed.tab.heldButton, undefined)
  assert.strictEqual(done.mode, "cdp")

  // A transport failure mid-sequence must not leave the button held on the page.
  const failing = await withFixtureTab({ failMouseMoveAt: 3 })
  await assert.rejects(failing.adapter.drag(failing.tabId, { fromX: 100, fromY: 200, toX: 400, toY: 200, steps: 5 }), /transport error/)
  const failedSession = failing.tab.sessions[0]
  const types = mouseOf(failedSession).map((params) => params.type)
  assert.strictEqual(types.at(-1), "mouseReleased", "the held button is released although the sequence failed")
  assert.strictEqual(mouseOf(failedSession).at(-1)!.buttons, 0)
  assert.strictEqual(failing.tab.heldButton, undefined, "no mouse button is left held")
  assert.strictEqual(failedSession.closed, true)
})

test("type inserts text into the focused element and refuses text above the bound", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  const result = await adapter.type(tabId, { text: "Example text" })
  assert.deepStrictEqual(result.events, ["insertText"], "one bounded command, not a key sequence")
  assert.strictEqual(result.characters, 12)
  assert.deepStrictEqual(tab.typed, ["Example text"])
  assert.strictEqual(tab.sessions[0].sent.find((entry) => entry.method === "Input.insertText")?.sessionId, tab.sessions[0].pageSessionId)
  await assert.rejects(adapter.type(tabId, { text: "" }), BrowserArgumentError)

  const bounded = await withFixtureTab({ maxTypeChars: 4 })
  await assert.rejects(bounded.adapter.type(bounded.tabId, { text: "Example text" }), (error: unknown) =>
    error instanceof BrowserArgumentError && /refused, not truncated/.test(error.message))
})

test("key dispatches keyDown then keyUp; modifiers travel as a bitmask and suppress text", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  const plain = await adapter.key(tabId, { key: "a" })
  assert.deepStrictEqual(plain.events, ["keyDown", "keyUp"])
  const down = keysOf(tab.sessions[0])[0]
  assert.strictEqual(down.key, "a")
  assert.strictEqual(down.code, "KeyA")
  assert.strictEqual(down.windowsVirtualKeyCode, 97)
  assert.strictEqual(down.text, "a")
  assert.deepStrictEqual(tab.typed, ["a"], "the character reached the page")
  assert.strictEqual(tab.heldKey, undefined, "no key is left down")

  await adapter.key(tabId, { key: "Enter" })
  const enter = keysOf(tab.sessions[1])[0]
  assert.strictEqual(enter.code, "Enter")
  assert.strictEqual(enter.windowsVirtualKeyCode, 13)
  assert.strictEqual(enter.type, "keyDown")

  await adapter.key(tabId, { key: "a", modifiers: ["Ctrl"] as unknown as BrowserModifier[] })
  const combo = keysOf(tab.sessions[2])[0]
  assert.strictEqual(combo.type, "rawKeyDown", "a modified key carries no character text")
  assert.strictEqual(combo.modifiers, 2, "the Control modifier bit")
  assert.strictEqual(combo.text, undefined)
  // The plain "a" and Enter's carriage return reached the page; the Ctrl combination added none.
  assert.strictEqual(tab.typed.length, 2, "the combination was not typed as a character")
  assert.deepStrictEqual(tab.typed, ["a", "\r"])

  await adapter.key(tabId, { key: "a", modifiers: ["Shift"] })
  assert.strictEqual(keysOf(tab.sessions[3])[0].text, "A", "Shift uppercases the character")

  await assert.rejects(adapter.key(tabId, { key: "Shift" }), BrowserArgumentError,
    "a key name is one key, not a modifier-only call")
})

test("viewport configures, queries and resets emulation independently per tab", async () => {
  const host = new FakeHost()
  const first = new FakeTab(host, fixtureUrl())
  const second = new FakeTab(host, "https://other.example.test/")
  host.tabs.push(first, second)
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const [landscapeTarget, otherTarget] = listed.tabs

  const landscape = await adapter.viewport(landscapeTarget.id, { width: 1920, height: 1080, deviceScaleFactor: 1 })
  assert.strictEqual(landscape.emulated, true)
  assert.strictEqual(landscape.width, 1920)
  assert.strictEqual(landscape.height, 1080)
  assert.strictEqual(landscape.cssWidth, 1920, "the live CSS viewport follows the emulation")

  const portrait = await adapter.viewport(landscapeTarget.id, { width: 1080, height: 1920 })
  assert.strictEqual(portrait.width, 1080)
  assert.strictEqual(portrait.height, 1920)
  assert.strictEqual(portrait.deviceScaleFactor, 1, "a dimension left out falls back to the recorded state")

  const queried = await adapter.viewport(landscapeTarget.id)
  assert.strictEqual(queried.emulated, true)
  assert.strictEqual(queried.cssWidth, 1080)
  assert.strictEqual(queried.cssHeight, 1920)

  // Independence: the other identified tab is untouched by either configuration.
  const other = await adapter.viewport(otherTarget.id)
  assert.strictEqual(other.emulated, false)
  assert.strictEqual(other.cssWidth, 1280, "the other tab keeps the host-controlled viewport")

  const reset = await adapter.viewport(landscapeTarget.id, { reset: true })
  assert.strictEqual(reset.emulated, false)
  const afterReset = await adapter.viewport(landscapeTarget.id)
  assert.strictEqual(afterReset.emulated, false)
  assert.strictEqual(afterReset.cssWidth, 1280, "the tab returned to the host-controlled viewport")
  assert.strictEqual(first.sessions.length, 5, "each call opened and closed its own session")
})

test("a recorded emulation is re-applied on the session a later operation opens", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  await adapter.viewport(tabId, { width: 960, height: 540, deviceScaleFactor: 2 })
  const clicked = await adapter.click(tabId, { x: 100, y: 100 })
  assert.strictEqual(clicked.viewportReapplied, true, "the click reports that the emulation was re-applied")
  const session = tab.sessions.at(-1)!
  const emulation = session.sent.find((entry) => entry.method === "Emulation.setDeviceMetricsOverride")
  assert.ok(emulation, "the recorded emulation is applied on the new session")
  assert.strictEqual(emulation.sessionId, session.pageSessionId, "and is routed on the page session")
  assert.strictEqual((emulation.params as Record<string, unknown>).width, 960)
  assert.strictEqual((emulation.params as Record<string, unknown>).deviceScaleFactor, 2)
})

test("screenshot reports image dimensions and the measured image-to-CSS mapping", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  await adapter.viewport(tabId, { width: 960, height: 540, deviceScaleFactor: 2 })
  await adapter.scroll(tabId, { deltaY: 300 })
  const captured = await adapter.screenshot(tabId)
  assert.strictEqual(captured.mode, "cdp")
  const geometry = captured.image.geometry!
  assert.strictEqual(geometry.imageWidth, 1920, "the image is the emulated viewport at the device scale factor")
  assert.strictEqual(geometry.imageHeight, 1080)
  assert.strictEqual(geometry.cssWidth, 960)
  assert.strictEqual(geometry.cssHeight, 540)
  assert.strictEqual(geometry.deviceScaleFactor, 2)
  assert.strictEqual(geometry.pixelsPerCssX, 2)
  assert.strictEqual(geometry.pixelsPerCssY, 2)
  assert.strictEqual(geometry.cssPerImageX, 0.5, "one image pixel is half a CSS pixel here")
  assert.strictEqual(geometry.cssPerImageY, 0.5)
  assert.strictEqual(geometry.scrollY, 300, "the visual viewport offset at capture")
  assert.match(geometry.basis, /Page\.getLayoutMetrics/)
  assert.match(geometry.note, /CSS viewport pixels/)
  // The two spaces are not identical: the image's centre converts to the CSS centre.
  assert.strictEqual((geometry.imageWidth! / 2) * geometry.cssPerImageX!, 480)
})

test("an LM capture reports no measured mapping instead of assuming pixels equal coordinates", async () => {
  const host = new FakeHost()
  const adapter = new NativeBrowserAdapter(host.asLmOnlyHost())
  host.lmPages.set(randomUUID(), fixtureUrl())
  const opened = await adapter.open(fixtureUrl())
  const captured = await adapter.screenshot(opened.id)
  assert.strictEqual(captured.mode, "lm")
  const geometry = captured.image.geometry!
  assert.match(geometry.basis, /unmeasured/)
  assert.strictEqual(geometry.cssPerImageX, undefined, "no ratio is invented")
  assert.match(geometry.note, /no measured pixel-to-CSS mapping/)
})

test("the serialized screenshot payload withholds the conversion mapping while the adapter retains it", async () => {
  const { adapter } = await withFixtureTab()
  const tool = browserTool(adapter, { approve: async () => true })
  const shot = await tool.run({ operation: "screenshot", tabId: "bt-1" })
  const body = JSON.parse(shot.output)
  assert.ok(shot.images?.length === 1)
  assert.ok(!shot.output.includes("base64,"), "the image bytes still never enter the text")
  // Asserted on the serialized payload the model actually receives, not on an internal object:
  // no conversion detail crosses at any depth.
  for (const hidden of HIDDEN_DETAIL_KEYS)
    assert.ok(!new RegExp(`"${hidden}"`).test(shot.output), `the serialized screenshot payload exposes ${hidden}`)
  assert.match(body.result.howToTarget, /perform no arithmetic/)
  assert.strictEqual(body.result.captureHash, body.result.contentHash)
  assert.strictEqual(body.result.unmeasured, undefined, "this capture is measured")
  // The mapping is withheld from the model, not discarded: the adapter still measures it.
  const geometry = adapter.latestCapture("bt-1")!.geometry
  assert.strictEqual(geometry.imageWidth, 1280)
  assert.strictEqual(geometry.cssWidth, 1280)
  assert.strictEqual(geometry.cssPerImageX, 1)
})

test("invalid input arguments are refused with the exact reason and touch nothing", async () => {
  const { adapter, tabId, tab } = await withFixtureTab()
  await assert.rejects(adapter.click(tabId, { x: "320", y: 240 } as never), (error: unknown) =>
    error instanceof BrowserArgumentError && /x/.test(error.message), "a string coordinate is refused, not coerced into a click")
  await assert.rejects(adapter.click(tabId, { x: 1, y: 1, button: "top" as never }), BrowserArgumentError)
  await assert.rejects(adapter.click(tabId, { x: 1, y: 1, modifiers: ["Space"] as never }), /unknown browser modifier/)
  await assert.rejects(adapter.click(tabId, { x: 1, y: 1, clickCount: 99 }), /clickCount/, "the click count is bounded")
  await assert.rejects(adapter.scroll(tabId, { deltaX: 0, deltaY: 0 }), /non-zero/)
  await assert.rejects(adapter.type(tabId, { text: "" }), BrowserArgumentError)
  await assert.rejects(adapter.key(tabId, { key: "Shift" }), BrowserArgumentError)
  await assert.rejects(adapter.viewport(tabId, { width: 0, height: 500 }), BrowserArgumentError)
  await assert.rejects(adapter.viewport(tabId, { deviceScaleFactor: 0 }), /deviceScaleFactor/)
  assert.strictEqual(tab.sessions.length, 0, "a refused argument opens no CDP session and touches no tab")
})

test("input on a closed tab is refused, never routed to another tab", async () => {
  const { adapter, tabId } = await withFixtureTab()
  await adapter.close(tabId)
  await assert.rejects(adapter.click(tabId, { x: 1, y: 1 }), BrowserNotFoundError)
  await assert.rejects(adapter.type(tabId, { text: "x" }), BrowserNotFoundError)
  await assert.rejects(adapter.viewport(tabId), BrowserNotFoundError)
})

test("input operations require approval; a viewport query does not", async () => {
  const { adapter } = await withFixtureTab()
  const unapproved = browserTool(adapter)
  const mutations = [
    { operation: "click", tabId: "bt-1", x: 10, y: 10 },
    { operation: "move", tabId: "bt-1", x: 10, y: 10 },
    { operation: "scroll", tabId: "bt-1", deltaY: 100 },
    { operation: "drag", tabId: "bt-1", fromX: 1, fromY: 1, toX: 2, toY: 2 },
    { operation: "type", tabId: "bt-1", text: "hi" },
    { operation: "key", tabId: "bt-1", key: "Enter" },
    { operation: "viewport", tabId: "bt-1", width: 1024, height: 768 }
  ]
  for (const call of mutations) {
    const result = await unapproved.run(call)
    assert.strictEqual(result.failed, true)
    assert.strictEqual(JSON.parse(result.output).error.code, "APPROVAL_REQUIRED", `${call.operation} changes application state`)
  }
  const readOnlyFor = unapproved.readOnlyFor!
  assert.strictEqual(readOnlyFor({ operation: "viewport" }), true, "a viewport query is a read")
  assert.strictEqual(readOnlyFor({ operation: "viewport", width: 1024 }), false, "configuring emulation is a mutation")
  assert.strictEqual(readOnlyFor({ operation: "viewport", reset: true }), false)
  assert.strictEqual(readOnlyFor({ operation: "click" }), false)
  assert.strictEqual(readOnlyFor({ operation: "move" }), false)
  assert.strictEqual(readOnlyFor({ operation: "type" }), false)
  assert.strictEqual(readOnlyFor({ operation: "key" }), false)
  assert.strictEqual(readOnlyFor({ operation: "scroll" }), false)
  assert.strictEqual(readOnlyFor({ operation: "drag" }), false)
  assert.strictEqual(readOnlyFor({ operation: "screenshot" }), true)
  assert.strictEqual(readOnlyFor({ operation: "list" }), true)

  const approved = browserTool(adapter, { approve: async () => true })
  const clicked = await approved.run({ operation: "click", tabId: "bt-1", x: 320, y: 240 })
  assert.strictEqual(JSON.parse(clicked.output).resultType, "browser_input")
  const configured = await approved.run({ operation: "viewport", tabId: "bt-1", width: 1080, height: 1920, deviceScaleFactor: 1 })
  assert.strictEqual(JSON.parse(configured.output).result.emulated, true)
  const queried = await approved.run({ operation: "viewport", tabId: "bt-1" })
  assert.strictEqual(JSON.parse(queried.output).result.emulated, true)
  const typed = await approved.run({ operation: "type", tabId: "bt-1", text: "Example text" })
  assert.strictEqual(JSON.parse(typed.output).result.characters, 12)
})

test("an unservable Input verb is reported as a capability failure, not a success", async () => {
  const host = new FakeHost()
  host.cdpInputUnsupported = true
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  await assert.rejects(adapter.click(listed.tabs[0].id, { x: 10, y: 10 }), (error: unknown) =>
    error instanceof BrowserCapabilityError && /Input\.dispatchMouseEvent/.test(error.message))
  await assert.rejects(adapter.type(listed.tabs[0].id, { text: "x" }), (error: unknown) =>
    error instanceof BrowserCapabilityError && /Input\.insertText/.test(error.message))
  assert.strictEqual(tab.heldButton, undefined, "no button is left held when the verb is unservable")
  // Refresh stays independent of the Input domain, as capture is of it.
  assert.strictEqual((await adapter.refresh(listed.tabs[0].id, 0)).responded, true)
})

test("the local fixture page carries every interactive target the operations need", () => {
  const page = fixturePage()
  assert.ok(fs.existsSync(page), `the fixture page resolves (${page})`)
  const html = fs.readFileSync(page, "utf8")
  for (const id of ["button", "double", "field", "hover", "scroller", "drag"]) {
    assert.ok(html.includes(`id="${id}"`), `the fixture page carries #${id}`)
  }
  assert.ok(html.includes("overflow-y: auto"), "the fixture has scrollable content")
  assert.ok(html.includes(":hover"), "the fixture has a hover target")
  assert.ok(!/fetch\(|XMLHttpRequest|https?:\/\//.test(html), "the fixture makes no network requests")
})

/**
 * Coordinate-correction coverage: the coordinate space an input supplies, the internal
 * conversion Moriarty performs, the measured versus configured mapping source, delivered-image
 * resizing, capture identity and observation association, stale geometry, and the
 * supplied-versus-resolved coordinates an input result reports.
 */

/** An adapter over the fixture tab, built with the coordinate options a test needs. */
const coordinateTab = async (options: { coordinateScaleFactor?: number | (() => number | undefined); deliveredImageSize?: (bytes: Buffer, mimeType: string) => { width: number; height: number } | undefined; captureObservations?: (contentHash: string) => string | undefined } = {}): Promise<{ host: FakeHost; adapter: NativeBrowserAdapter; tabId: string; tab: FakeTab }> => {
  const host = new FakeHost()
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  const adapter = new NativeBrowserAdapter(host.asHost(), options)
  const listed = await adapter.list()
  return { host, adapter, tabId: listed.tabs[0].id, tab }
}

test("image-space coordinates are converted internally from the measured mapping of a capture", async () => {
  const { adapter, tabId, tab } = await coordinateTab()
  await adapter.viewport(tabId, { width: 960, height: 540, deviceScaleFactor: 2 })
  const captured = await adapter.screenshot(tabId)
  // The image is 1920x1080 over a 960x540 CSS viewport: one image pixel is half a CSS pixel.
  const result = await adapter.click(tabId, { x: 1200, y: 600, coordinateSpace: "image", captureHash: captured.image.contentHash })
  assert.strictEqual(result.coordinates?.space, "image")
  assert.strictEqual(result.coordinates?.source, "measured_capture", "the measured mapping supplied it")
  assert.deepStrictEqual(result.coordinates?.supplied, { x: 1200, y: 600 }, "the supplied coordinates are reported")
  assert.deepStrictEqual(result.coordinates?.css, { x: 600, y: 300 }, "the resolved CSS coordinates are reported")
  assert.strictEqual(result.coordinates?.scale, 0.5)
  assert.strictEqual(result.coordinates?.captureHash, captured.image.contentHash)
  assert.strictEqual(result.coordinates?.stale, false)
  assert.strictEqual(result.x, 600, "the operation's coordinate is the resolved CSS value")
  const press = mouseOf(tab.sessions.at(-1)!).find((params) => params.type === "mousePressed")!
  assert.strictEqual(press.x, 600, "the dispatched coordinate is the resolved CSS value, never the image pixel")
  assert.strictEqual(press.y, 300)
  assert.match(result.coordinates?.note ?? "", /converted internally by Moriarty/)
})

test("the configured fallback supplies the mapping when no measurement exists, and says so", async () => {
  const { adapter, tabId } = await coordinateTab({ coordinateScaleFactor: 2 })
  assert.strictEqual(adapter.latestCapture(tabId), undefined, "no capture exists yet")
  const result = await adapter.click(tabId, { x: 400, y: 200, coordinateSpace: "image" })
  assert.strictEqual(result.coordinates?.source, "configured_fallback")
  assert.deepStrictEqual(result.coordinates?.css, { x: 200, y: 100 }, "200% scaling divides image pixels by 2")
  assert.strictEqual(result.coordinates?.scaleFactor, 2, "the conventional factor is reported")
  assert.strictEqual(result.coordinates?.configuredScaleFactor, 2, "the configured value is reported verbatim")
  assert.strictEqual(result.coordinates?.scale, 0.5, "the internal reciprocal multiplier is reported separately")
  assert.match(result.coordinates?.note ?? "", /coordinateScaleFactor = 2 image pixels per CSS pixel/)
})

test("the measured mapping is preferred over the configured fallback", async () => {
  const { adapter, tabId } = await coordinateTab({ coordinateScaleFactor: 1.5 })
  await adapter.viewport(tabId, { width: 640, height: 480, deviceScaleFactor: 2 })
  await adapter.screenshot(tabId)
  const result = await adapter.click(tabId, { x: 100, y: 100, coordinateSpace: "image" })
  assert.strictEqual(result.coordinates?.source, "measured_capture", "measurement wins over the configured 1.5")
  assert.deepStrictEqual([result.coordinates?.scale, result.coordinates?.scaleFactor], [0.5, 2], "the measured mapping supplies both the multiplier and the conventional factor")
})

test("CSS coordinates keep their existing meaning by default", async () => {
  const { adapter, tabId, tab } = await coordinateTab({ coordinateScaleFactor: 2 })
  const result = await adapter.click(tabId, { x: 320, y: 240 })
  assert.strictEqual(result.coordinates?.space, "css")
  assert.strictEqual(result.coordinates?.source, "css", "no conversion source is invented")
  assert.deepStrictEqual(result.coordinates?.css, { x: 320, y: 240 })
  assert.strictEqual(result.coordinates?.scale, undefined, "a CSS coordinate is not scaled")
  assert.strictEqual(result.x, 320)
  assert.strictEqual(mouseOf(tab.sessions[0]).find((params) => params.type === "mousePressed")!.x, 320)
})

test("an image-space call with no mapping is refused and points at observation, not arithmetic", async () => {
  const { adapter, tabId } = await coordinateTab()
  await assert.rejects(adapter.click(tabId, { x: 10, y: 10, coordinateSpace: "image" }), (error: unknown) =>
    error instanceof BrowserArgumentError && /no usable coordinate mapping/.test(error.message))
})

test("a bad coordinate space, capture hash or delivered size is refused before any session", async () => {
  const { adapter, tabId, tab } = await coordinateTab()
  await assert.rejects(adapter.click(tabId, { x: 1, y: 1, coordinateSpace: "canvas" as never }), /coordinateSpace/)
  await assert.rejects(adapter.click(tabId, { x: 1, y: 1, coordinateSpace: 7 as never }), /coordinateSpace/)
  await assert.rejects(adapter.click(tabId, { x: 1, y: 1, captureHash: "" }), /captureHash/)
  await assert.rejects(adapter.click(tabId, { x: 1, y: 1, deliveredWidth: 0 }), /deliveredWidth/)
  assert.strictEqual(tab.sessions.length, 0, "a refused coordinate identity opens no CDP session and touches no tab")
})

test("an invalid configured scaling factor is refused rather than applied", async () => {
  const negative = await coordinateTab({ coordinateScaleFactor: -1 })
  await assert.rejects(negative.adapter.click(negative.tabId, { x: 1, y: 1, coordinateSpace: "image" }), (error: unknown) =>
    error instanceof BrowserArgumentError && /image pixels per CSS pixel/.test(error.message))
  const absurd = await coordinateTab({ coordinateScaleFactor: 500 })
  await assert.rejects(absurd.adapter.click(absurd.tabId, { x: 1, y: 1, coordinateSpace: "image" }), /coordinateScaleFactor/)
  const notANumber = await coordinateTab({ coordinateScaleFactor: Number.NaN })
  await assert.rejects(notANumber.adapter.click(notANumber.tabId, { x: 1, y: 1, coordinateSpace: "image" }), /finite number/)
  // Zero means automatic: no fallback is invented, so an unmeasured image-space call is refused,
  // and the refusal names a route to observation rather than arithmetic.
  const automatic = await coordinateTab({ coordinateScaleFactor: 0 })
  await assert.rejects(automatic.adapter.click(automatic.tabId, { x: 1, y: 1, coordinateSpace: "image" }), /no usable coordinate mapping/)
  // A resolver reads the setting at each input, so an absent setting means automatic.
  const resolver = await coordinateTab({ coordinateScaleFactor: () => undefined })
  const result = await resolver.adapter.click(resolver.tabId, { x: 5, y: 5 })
  assert.strictEqual(result.coordinates?.source, "css")
})
test("the configured factor is read as conventional display scaling, not as a reciprocal", async () => {
  const hundred = await coordinateTab({ coordinateScaleFactor: 1 })
  const exact = await hundred.adapter.click(hundred.tabId, { x: 320, y: 240, coordinateSpace: "image" })
  assert.deepStrictEqual(exact.coordinates?.css, { x: 320, y: 240 }, "1 is 100% scaling: image pixels equal CSS pixels")
  const d180 = await coordinateTab({ coordinateScaleFactor: 1.8 })
  const live = await d180.adapter.click(d180.tabId, { x: 1800, y: 1080, coordinateSpace: "image" })
  assert.deepStrictEqual(live.coordinates?.css, { x: 1000, y: 600 }, "180% scaling divides image pixels by 1.8")
  const d200 = await coordinateTab({ coordinateScaleFactor: 2 })
  const doubled = await d200.adapter.click(d200.tabId, { x: 2160, y: 1920, coordinateSpace: "image" })
  assert.deepStrictEqual(doubled.coordinates?.css, { x: 1080, y: 960 }, "200% scaling divides image pixels by 2")
  assert.ok((live.coordinates?.note ?? "").includes("coordinateScaleFactor = 1.8 image pixels per CSS pixel"))
})

test("image-space targeting refuses stale captures and changed geometry instead of applying a newer mapping", async () => {
  const { adapter, tabId, tab } = await coordinateTab()
  await adapter.screenshot(tabId)
  // A cited capture that is not the newest: refused, with a route to a fresh observation.
  await assert.rejects(adapter.click(tabId, { x: 100, y: 100, coordinateSpace: "image", captureHash: "f".repeat(64) }), (error: unknown) =>
    error instanceof BrowserArgumentError && /not the newest capture/.test(error.message) && /fresh browser\.screenshot\(\)/.test(error.message))
  // The viewport changed after the capture: the mapping is from older geometry, so targeting refuses.
  await adapter.viewport(tabId, { width: 960, height: 540, deviceScaleFactor: 1 })
  await assert.rejects(adapter.click(tabId, { x: 100, y: 100, coordinateSpace: "image" }), (error: unknown) =>
    error instanceof BrowserArgumentError && /older geometry/.test(error.message))
  // Neither refusal dispatched input: the newest session carries no mouse events.
  assert.strictEqual(mouseOf(tab.sessions.at(-1)!).length, 0)
})

test("delivered image resizing is accounted for in the conversion", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  // The delivery pipeline halves the image on its way to the model.
  const adapter = new NativeBrowserAdapter(host.asHost(), {
    deliveredImageSize: (bytes, mimeType) => {
      const size = imageSizeOf(bytes, mimeType)
      return size ? { width: size.width / 2, height: size.height / 2 } : undefined
    }
  })
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  const captured = await adapter.screenshot(tabId)
  assert.strictEqual(captured.image.deliveredWidth, 640)
  assert.strictEqual(captured.image.deliveredHeight, 360)
  assert.match(captured.image.deliveredResize ?? "", /delivered against 1280x720 captured/)
  const record = adapter.latestCapture(tabId)!
  assert.strictEqual(record.deliveredWidth, 640, "the record carries the delivered size")
  // CSS 1280 over a delivered width of 640: one image pixel is two CSS pixels.
  const result = await adapter.click(tabId, { x: 100, y: 100, coordinateSpace: "image" })
  assert.strictEqual(result.coordinates?.scale, 2)
  assert.deepStrictEqual(result.coordinates?.css, { x: 200, y: 200 })
  assert.strictEqual(result.coordinates?.imageWidth, 640, "the image space is the delivered image, not the PNG")
  // A caller that knows the delivered size states it, and the conversion follows it.
  const stated = await adapter.click(tabId, { x: 100, y: 100, coordinateSpace: "image", deliveredWidth: 320, deliveredHeight: 180 })
  assert.strictEqual(stated.coordinates?.scale, 4)
  assert.strictEqual(stated.coordinates?.imageWidth, 320)
})

test("a coordinate-based input is associated with the screenshot observation UUID", async () => {
  const observations = new Map<string, string>()
  const { adapter, tabId } = await coordinateTab({ captureObservations: (hash) => observations.get(hash) })
  const captured = await adapter.screenshot(tabId)
  observations.set(captured.image.contentHash, "11111111-1111-4111-8111-111111111111")
  const matched = await adapter.click(tabId, { x: 10, y: 10, coordinateSpace: "image", observationId: "11111111-1111-4111-8111-111111111111" })
  assert.strictEqual(matched.coordinates?.observationMatch, "matched")
  const mismatch = await adapter.click(tabId, { x: 10, y: 10, coordinateSpace: "image", observationId: "22222222-2222-4222-8222-222222222222" })
  assert.strictEqual(mismatch.coordinates?.observationMatch, "mismatch")
  // A host that supplies no observation for the capture: the association is said unverified,
  // never inferred from a mismatch.
  const unlinked = await coordinateTab({ captureObservations: () => undefined })
  await unlinked.adapter.screenshot(unlinked.tabId)
  const unverified = await unlinked.adapter.click(unlinked.tabId, { x: 10, y: 10, coordinateSpace: "image", observationId: "33333333-3333-4333-8333-333333333333" })
  assert.strictEqual(unverified.coordinates?.observationMatch, "unverified", "an association the host does not supply is said, never guessed")
})

test("the tool converts image coordinates internally and reports neither space to the model", async () => {
  const { adapter, tabId, tab } = await coordinateTab()
  const tool = browserTool(adapter, { approve: async () => true })
  const shot = await tool.run({ operation: "screenshot", tabId })
  const body = JSON.parse(shot.output)
  assert.strictEqual(body.result.captureHash, body.result.contentHash)
  const clicked = await tool.run({ operation: "click", tabId, x: 400, y: 300, coordinateSpace: "image", captureHash: body.result.captureHash })
  const input = JSON.parse(clicked.output)
  assert.strictEqual(input.resultType, "browser_input")
  exposesNothing(clicked.output, "direct input")
  assert.ok(input.result.events.includes("mousePressed"), "the dispatched sequence is still confirmed")
  // The conversion still happened, over the verified CDP transport.
  assert.strictEqual(mouseOf(tab.sessions.at(-1)!).find((params) => params.type === "mousePressed")!.x, 400)
  // The complete metadata is retained and served only on explicit request.
  const diagnostics = JSON.parse((await tool.run({ operation: "diagnostics", tabId })).output)
  assert.strictEqual(diagnostics.resultType, "browser_diagnostics")
  assert.strictEqual(diagnostics.result.retained, 1)
  assert.strictEqual(diagnostics.result.mappings[0].resolution.source, "measured_capture")
  assert.deepStrictEqual(diagnostics.result.mappings[0].resolution.css, { x: 400, y: 300 })
  assert.strictEqual(diagnostics.result.mappings[0].resolution.supplied?.x, 400)
  assert.ok(!shot.output.includes("base64,"), "the image bytes still never enter the text")
  assert.ok(!clicked.output.includes("base64,"), "an input payload carries no image bytes")
})

test("image-space input still requires approval, and an unservable verb holds nothing", async () => {
  const { adapter, tabId } = await coordinateTab()
  const unapproved = browserTool(adapter)
  const refused = await unapproved.run({ operation: "click", tabId, x: 10, y: 10, coordinateSpace: "image" })
  assert.strictEqual(refused.failed, true)
  assert.strictEqual(JSON.parse(refused.output).error.code, "APPROVAL_REQUIRED", "coordinate space does not soften a mutation")

  const host = new FakeHost()
  host.cdpInputUnsupported = true
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  const adapter2 = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter2.list()
  await adapter2.screenshot(listed.tabs[0].id)
  await assert.rejects(adapter2.click(listed.tabs[0].id, { x: 10, y: 10, coordinateSpace: "image" }), /dispatchMouseEvent/)
  assert.strictEqual(tab.heldButton, undefined, "no button is left held when the verb is unservable")
})

test("drag and scroll convert their coordinates and keep their measured behaviour", async () => {
  const { adapter, tabId, tab } = await coordinateTab()
  await adapter.viewport(tabId, { width: 640, height: 480, deviceScaleFactor: 2 })
  const captured = await adapter.screenshot(tabId)
  const drag = await adapter.drag(tabId, { fromX: 200, fromY: 100, toX: 400, toY: 100, coordinateSpace: "image", captureHash: captured.image.contentHash, steps: 2 })
  assert.strictEqual(drag.coordinates?.scale, 0.5)
  assert.deepStrictEqual(drag.dragStart, { x: 100, y: 50 }, "the drag's start is reported resolved as well")
  assert.deepStrictEqual(drag.coordinates?.css, { x: 200, y: 50 })
  const moves = mouseOf(tab.sessions.at(-1)!).filter((params) => params.type === "mouseMoved").map((params) => params.x)
  assert.deepStrictEqual(moves, [100, 150, 200], "the interpolation runs in CSS space between the resolved endpoints")
  assert.strictEqual(tab.heldButton, undefined)

  const scrolled = await adapter.scroll(tabId, { x: 100, y: 100, deltaY: 200, coordinateSpace: "image" })
  assert.strictEqual(scrolled.coordinates?.source, "measured_capture")
  assert.strictEqual(scrolled.x, 50, "the wheel point is the resolved CSS coordinate")
  assert.strictEqual(scrolled.scrollPointSource, "caller")
  const measured = await adapter.scroll(tabId, { deltaY: 200 })
  assert.strictEqual(measured.coordinates?.source, "measured_point", "a measured point is reported as such")
  assert.strictEqual(measured.scrollPointSource, "measured")
})

/**
 * Exposure-policy coverage: the serialized model-facing payloads, the projection-boundary guard,
 * retention behind it, and the manuals that must not teach the conversion.
 */

/** Every hidden key, at any nesting depth, absent from one serialized payload. */
const exposesNothing = (payload: string, label: string): void => {
  for (const hidden of HIDDEN_DETAIL_KEYS)
    assert.ok(!new RegExp(`"${hidden}"`).test(payload), `the serialized ${label} exposes ${hidden}`)
}

test("an ordinary input payload carries no scaling factor, ratio, DPR or resolved coordinate", async () => {
  const { adapter, tabId } = await coordinateTab({ coordinateScaleFactor: 2 })
  const tool = browserTool(adapter, { approve: async () => true })
  const calls = [
    { operation: "click", tabId, x: 400, y: 200, coordinateSpace: "image" },
    { operation: "move", tabId, x: 400, y: 200, coordinateSpace: "image" },
    { operation: "scroll", tabId, x: 400, y: 200, deltaY: 200, coordinateSpace: "image" },
    { operation: "drag", tabId, fromX: 200, fromY: 100, toX: 400, toY: 100, coordinateSpace: "image" },
    { operation: "click", tabId, x: 320, y: 240 }
  ]
  for (const call of calls) {
    const result = await tool.run(call as Record<string, unknown>)
    assert.strictEqual(JSON.parse(result.output).ok, true, `${call.operation} succeeds`)
    exposesNothing(result.output, call.operation)
    assert.ok(!/scaling factor|image pixels per CSS pixel|reciprocal|divide/.test(result.output), "no conversion prose reaches the model")
    assert.ok(!result.summary.includes("scaling"), "the step summary teaches no conversion either")
  }
  // The configured factor is applied exactly, while staying invisible. One dedicated click is
  // performed after the loop so the newest retained mapping is unambiguously that click.
  const configuredClick = await tool.run({ operation: "click", tabId, x: 400, y: 200, coordinateSpace: "image" })
  exposesNothing(configuredClick.output, "configured click")
  const diagnostics = JSON.parse((await tool.run({ operation: "diagnostics", tabId })).output)
  const applied = diagnostics.result.mappings.at(-1)!.resolution
  assert.strictEqual(applied.space, "image")
  assert.strictEqual(applied.source, "configured_fallback")
  assert.deepStrictEqual(applied.css, { x: 200, y: 100 }, "200% scaling divides, and the model never sees it")
  assert.strictEqual(applied.source, "configured_fallback")
  assert.deepStrictEqual(applied.css, { x: 200, y: 100 }, "200% scaling divides, and the model never sees it")
})

test("a chained invocation is reduced identically to a direct operation call", async () => {
  const { adapter, tabId } = await coordinateTab()
  const tool = browserTool(adapter, { approve: async () => true })
  await adapter.screenshot(tabId)
  const chained = await tool.run({ expression: `browser.click({"tabId":"${tabId}","x":400,"y":200,"coordinateSpace":"image"})` })
  assert.strictEqual(JSON.parse(chained.output).resultType, "browser_input")
  exposesNothing(chained.output, "chained input")
  const chainedShot = await tool.run({ expression: `browser.screenshot({"tabId":"${tabId}"})` })
  exposesNothing(chainedShot.output, "chained screenshot")
})

test("a stale targeting refusal is actionable and carries no conversion detail", async () => {
  const { adapter, tabId } = await coordinateTab()
  await adapter.screenshot(tabId)
  const tool = browserTool(adapter, { approve: async () => true })
  const clicked = await tool.run({ operation: "click", tabId, x: 100, y: 100, coordinateSpace: "image", captureHash: "f".repeat(64) })
  assert.strictEqual(clicked.failed, true)
  const body = JSON.parse(clicked.output)
  assert.strictEqual(body.error.code, "INVALID_ARGUMENT")
  assert.match(body.error.recovery ?? "", /fresh browser\.screenshot\(\)/, "the recovery directs a fresh observation")
  exposesNothing(clicked.output, "stale refusal")
  assert.ok(!/scaling factor|image pixels per CSS pixel|reciprocal|divide/.test(clicked.output), "the refusal teaches no conversion arithmetic")
})

test("diagnostics is a read that needs no approval and returns complete metadata", async () => {
  const { adapter, tabId } = await coordinateTab({ coordinateScaleFactor: 1.8 })
  const tool = browserTool(adapter)
  assert.strictEqual(tool.readOnlyFor!({ operation: "diagnostics" }), true, "a diagnostic read needs no approval")
  await adapter.click(tabId, { x: 1800, y: 1080, coordinateSpace: "image" })
  const result = await tool.run({ operation: "diagnostics", tabId })
  assert.strictEqual(result.failed, undefined)
  const body = JSON.parse(result.output)
  assert.strictEqual(body.result.retained, 1)
  const resolution = body.result.mappings[0].resolution
  assert.strictEqual(resolution.scaleFactor, 1.8, "the conventional factor is inspectable here")
  assert.strictEqual(resolution.scale, 1 / 1.8, "the internal multiplier is inspectable here")
  assert.match(resolution.note, /converted internally by Moriarty/)
  // Every tab, when no id is given.
  const all = JSON.parse((await tool.run({ operation: "diagnostics" })).output)
  assert.strictEqual(all.result.tabId, null)
  assert.strictEqual(all.result.retained, 1)
})

test("the projection-boundary guard strips hidden detail from any retained payload", () => {
  const payload = {
    ok: true,
    result: {
      tabId: "bt-1",
      coordinates: { space: "image", supplied: { x: 400, y: 200 }, css: { x: 200, y: 100 }, source: "configured_fallback", scaleFactor: 2, scale: 0.5, note: "divide by the factor", stale: false, staleNote: "older geometry" },
      imageSpace: { width: 1280, height: 720, basis: "unmeasured" }
    }
  }
  const text = redactImplementationDetails(payload)
  const parsed = JSON.parse(text)
  exposesNothing(text, "guarded payload")
  assert.strictEqual(parsed.result.tabId, "bt-1", "the useful fields survive")
  assert.strictEqual(parsed.ok, true)
  // The guard's contract is key-level stripping: every conversion detail is gone at every depth,
  // while fields that are not implementation detail stay exactly as they were.
  assert.strictEqual(parsed.result.coordinates?.css, undefined, "the resolved coordinate is stripped")
  assert.strictEqual(parsed.result.coordinates?.source, undefined, "the mapping provenance is stripped")
  assert.strictEqual(parsed.result.coordinates?.scaleFactor, undefined, "the factor is stripped")
  assert.strictEqual(parsed.result.coordinates?.scale, undefined, "the internal multiplier is stripped")
  assert.strictEqual(parsed.result.coordinates?.note, undefined, "the conversion prose is stripped")
  assert.strictEqual(parsed.result.coordinates?.staleNote, undefined, "the stale prose is stripped")
  assert.strictEqual(parsed.result.imageSpace, undefined, "the delivered-image detail is stripped")
  assert.ok(parsed.result.coordinates?.supplied, "coordinates the caller itself supplied are not implementation detail")
  // A payload that is not structured JSON is returned as it is, never mangled.
  assert.strictEqual(redactImplementationDetails("plain text result"), "plain text result")
  // A guard cannot inflate a body past its bound.
  assert.ok(redactImplementationDetails({ a: "x".repeat(30000) }, 100).includes("[bounded]"))
})

test("the browser manuals describe targeting without the conversion mathematics", async () => {
  const { adapter } = await withFixtureTab()
  const tool = browserTool(adapter, { approve: async () => true })
  for (const address of ["browser", "browser.click", "browser.move", "browser.scroll", "browser.drag", "browser.screenshot"]) {
    const manual = await tool.run({ operation: "man", address })
    assert.ok(!/cssPerImage|pixelsPerCss|scaling factor|reciprocal|device pixel ratio|divide/.test(manual.output), `${address} teaches the conversion mathematics`)
    // The conversion is stated as internal where a coordinate is targeted; the manuals must not
    // repeat the instruction on every method, which is the redundancy this policy removes.
    if (address === "browser" || address === "browser.click" || address === "browser.move" || address === "browser.screenshot")
      assert.match(manual.output, /Moriarty converts internally|Moriarty converts it internally/, `${address} states the conversion is internal`)
  }
  assert.match((await tool.run({ operation: "man", address: "browser" })).output, /Moriarty converts it internally/, "the namespace manual states the conversion is internal")
  const diagnostics = await tool.run({ operation: "man", address: "browser.diagnostics" })
  assert.match(diagnostics.output, /found/, "the diagnostics method is discoverable")
})

/**
 * Stage 3 coverage: automatic geometry acquisition, structural inspection with element
 * references, element-relative interaction through the native dispatcher, console
 * observation, and the model-facing exposure of the new contracts.
 */

const geometryPayload = (width = 1280, height = 720, dpr = 1): string =>
  JSON.stringify({ width, height, devicePixelRatio: dpr, scrollX: 0, scrollY: 0, visualViewport: null })

test("capture geometry falls back to an internal Runtime.evaluate measurement when layout metrics are unusable", async () => {
  const host = new FakeHost()
  host.unusableLayoutMetrics = true
  host.evaluate = (expression) => {
    if (/innerWidth/.test(expression)) return geometryPayload()
    throw new Error("unexpected evaluation expression")
  }
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const captured = await adapter.screenshot(listed.tabs[0].id)
  const geometry = captured.image.geometry!
  assert.strictEqual(geometry.cssWidth, 1280, "the live viewport measurement supplies the CSS dimensions")
  assert.strictEqual(geometry.cssHeight, 720)
  assert.strictEqual(geometry.cssPerImageX, 1)
  assert.strictEqual(geometry.deviceScaleFactor, 1)
  assert.match(geometry.basis, /Runtime\.evaluate/)
  const session = tab.sessions.at(-1)!
  const evaluate = session.sent.find((entry) => entry.method === "Runtime.evaluate")
  assert.strictEqual(evaluate?.sessionId, session.pageSessionId, "the measurement runs on the same page session as the capture")
})

test("an LM-path capture is measured over the tab's own CDP page session when one exists", async () => {
  const host = new FakeHost()
  host.cdpScreenshotUnsupported = true
  host.evaluate = (expression) => {
    if (/innerWidth/.test(expression)) return geometryPayload()
    throw new Error("unexpected evaluation expression")
  }
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  // The fixture is a file:// URL, which the host listing's http(s) URL parsing cannot pair
  // with a tab: the explicit page id is the documented correlation route here.
  const pageId = randomUUID()
  host.lmPages.set(pageId, fixtureUrl())
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const captured = await adapter.screenshot(listed.tabs[0].id, { pageId })
  assert.strictEqual(captured.mode, "lm")
  const geometry = captured.image.geometry!
  assert.strictEqual(geometry.cssWidth, 1280, "the LM capture is measured, not reported unmeasured")
  assert.strictEqual(geometry.cssPerImageX, 1)
  assert.match(geometry.basis, /Runtime\.evaluate/)
})

test("browser.inspect walks the document, issues references and embeds its filters and bounds", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  host.evaluate = (expression) => {
    assert.match(expression, /document\.documentElement/, "the walker script is the composed inspection script")
    assert.match(expression, /"limit":150/, "the default bound is embedded")
    return JSON.stringify({
      url: "https://bench.test/",
      title: "Bench",
      viewport: { width: 1280, height: 720, devicePixelRatio: 1 },
      elements: [
        { tag: "button", id: "toggle", text: "TOGGLE: OFF", interactive: true, disabled: false, visible: true, inViewport: true, depth: 3, inShadow: false, slotted: false, path: [{ op: "child", i: 0 }, { op: "child", i: 1 }, { op: "child", i: 0 }], fingerprint: "BUTTON|toggle|TOGGLE: OFF" },
        { tag: "bench-control", id: "v-open", text: "OFF", interactive: true, disabled: false, visible: true, inViewport: true, depth: 4, inShadow: true, slotted: false, path: [{ op: "child", i: 0 }, { op: "child", i: 2 }, { op: "shadow" }, { op: "child", i: 0 }], fingerprint: "BENCH-CONTROL|v-open|OFF" }
      ],
      truncated: false
    })
  }
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const result = await adapter.inspect(listed.tabs[0].id)
  assert.strictEqual(result.matched, 2)
  assert.strictEqual(result.elements[0].ref, "el-1")
  assert.strictEqual(result.elements[1].ref, "el-2")
  assert.strictEqual(result.elements[1].inShadow, true, "the shadow-tree element is marked")
  assert.strictEqual(result.viewport.width, 1280)

  // Filters are embedded in the composed script.
  host.evaluate = (expression) => {
    assert.match(expression, /"filters":\{"text":"TEST LIGHT"\}/)
    return JSON.stringify({ url: "https://bench.test/", title: "", viewport: { width: 1280, height: 720 }, elements: [], truncated: false })
  }
  const filtered = await adapter.inspect(listed.tabs[0].id, { text: "TEST LIGHT" })
  assert.strictEqual(filtered.matched, 0)

  host.evaluate = (expression) => {
    assert.match(expression, /"interactive":true/)
    assert.match(expression, /"visible":true/)
    return JSON.stringify({ url: "https://bench.test/", title: "", viewport: { width: 1280, height: 720 }, elements: [], truncated: false })
  }
  await adapter.inspect(listed.tabs[0].id, { interactive: true, visible: true })

  // Geometry and styles are embedded only when explicitly requested, and reported when the
  // page answers them.
  host.evaluate = (expression) => {
    assert.match(expression, /"geometry":true/)
    assert.match(expression, /"styles":true/)
    return JSON.stringify({
      url: "https://bench.test/", title: "", viewport: { width: 1280, height: 720 },
      elements: [{ tag: "button", interactive: true, disabled: false, visible: true, inViewport: true, depth: 1, inShadow: false, slotted: false, path: [{ op: "child", i: 0 }], fingerprint: "BUTTON||", geometry: { rect: { x: 10, y: 20, width: 120, height: 44 }, content: { scrollWidth: 120, scrollHeight: 44, clientWidth: 120, clientHeight: 44 }, padding: { top: "8px", right: "14px", bottom: "8px", left: "14px" }, margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" }, font: { size: "15px", weight: "600" }, overflow: "visible", clipped: false }, styles: { display: "inline-block", cursor: "pointer" } }],
      truncated: false
    })
  }
  const measured = await adapter.inspect(listed.tabs[0].id, { geometry: true, styles: true })
  assert.strictEqual(measured.elements[0].geometry?.rect.width, 120, "the explicitly requested geometry is reported")
  assert.strictEqual(measured.elements[0].styles?.cursor, "pointer")

  // Ordinary inspection carries no geometry and no styles.
  host.evaluate = () => JSON.stringify({ url: "https://bench.test/", title: "", viewport: { width: 1280, height: 720 }, elements: [{ tag: "button", interactive: true, disabled: false, visible: true, inViewport: true, depth: 1, inShadow: false, slotted: false, path: [{ op: "child", i: 0 }], fingerprint: "BUTTON||" }], truncated: false })
  const ordinary = await adapter.inspect(listed.tabs[0].id)
  assert.strictEqual(ordinary.elements[0].geometry, undefined, "geometry is not part of an ordinary inspection")
  assert.strictEqual(ordinary.elements[0].styles, undefined)

  // Bounds are validated before any session, and a limit truncates the answer.
  await assert.rejects(adapter.inspect(listed.tabs[0].id, { limit: 0 }), BrowserArgumentError)
  host.evaluate = () => JSON.stringify({ url: "https://bench.test/", title: "", viewport: { width: 1280, height: 720 }, elements: [{ tag: "button", interactive: true, disabled: false, visible: true, inViewport: true, depth: 1, inShadow: false, slotted: false, path: [{ op: "child", i: 0 }], fingerprint: "BUTTON||a" }, { tag: "button", interactive: true, disabled: false, visible: true, inViewport: true, depth: 1, inShadow: false, slotted: false, path: [{ op: "child", i: 1 }], fingerprint: "BUTTON||b" }], truncated: false })
  const bounded = await adapter.inspect(listed.tabs[0].id, { limit: 1 })
  assert.strictEqual(bounded.matched, 1, "the bound truncates the returned elements")
})

test("click and move with an elementId resolve a validated point through the native dispatcher", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  // Inspect issues the reference; the resolver then answers with a validated point.
  const inspectPayload = JSON.stringify({ url: "https://bench.test/", title: "", viewport: { width: 1280, height: 720 }, elements: [{ tag: "button", interactive: true, disabled: false, visible: true, inViewport: true, depth: 1, inShadow: false, slotted: false, path: [{ op: "child", i: 0 }], fingerprint: "BUTTON|toggle|GO" }], truncated: false })
  host.evaluate = (expression) => {
    if (expression.includes("hitsSelf")) return JSON.stringify({ ok: true, x: 100, y: 200, scrolled: false })
    return inspectPayload
  }
  const inspected = await adapter.inspect(tabId)
  const ref = inspected.elements[0].ref
  const result = await adapter.click(tabId, { elementId: ref })
  assert.deepStrictEqual(result.events, ["mouseMoved", "mousePressed", "mouseReleased"])
  const press = mouseOf(tab.sessions.at(-1)!).find((params) => params.type === "mousePressed")!
  assert.strictEqual(press.x, 100, "the dispatched coordinate is the validated interaction point")
  assert.strictEqual(press.y, 200)
  assert.strictEqual(result.elementTarget?.ref, ref)
  assert.strictEqual(result.coordinates, undefined, "an element-targeted click applies no coordinate conversion")
  assert.strictEqual(tab.heldButton, undefined, "no button is left held")
  assert.strictEqual(tab.sessions.at(-1)!.closed, true, "the session closes after the operation")

  // Two targeting modes at once are refused.
  await assert.rejects(adapter.click(tabId, { elementId: ref, x: 5, y: 5 }), /not both/)

  // A reference that was never issued refuses with an actionable route.
  await assert.rejects(adapter.click(tabId, { elementId: "el-99999" }), /was not issued by browser\.inspect/)

  // A malformed reference is refused before any session.
  const sessionsBefore = tab.sessions.length
  await assert.rejects(adapter.click(tabId, { elementId: "elx" as never }), /el-N/)
  assert.strictEqual(tab.sessions.length, sessionsBefore, "a malformed elementId opens no session")

  // Navigation invalidates the reference: an actionable stale-reference result, no dispatch.
  host.evaluate = () => JSON.stringify({ ok: false, reason: "navigation", detail: "the document is now https://other.test/" })
  await assert.rejects(adapter.click(tabId, { elementId: ref }), (error: unknown) =>
    error instanceof BrowserArgumentError && /no longer available \(navigation/.test(error.message) && /browser\.inspect again/.test(error.message))
  assert.strictEqual(mouseOf(tab.sessions.at(-1)!).length, 0, "a stale reference dispatches nothing")

  // DOM replacement invalidates it too.
  host.evaluate = () => JSON.stringify({ ok: false, reason: "replaced", detail: "the element at that position is no longer the inspected one" })
  await assert.rejects(adapter.click(tabId, { elementId: ref }), /no longer available \(replaced/)

  // Disabled and obscured controls are refused with their exact reasons.
  host.evaluate = () => JSON.stringify({ ok: false, reason: "disabled", detail: "the element reports a disabled state" })
  await assert.rejects(adapter.click(tabId, { elementId: ref }), /disabled/)
  host.evaluate = () => JSON.stringify({ ok: false, reason: "obscured", detail: "no point of the element is exposed to hit-testing" })
  await assert.rejects(adapter.click(tabId, { elementId: ref }), /exposed to hit-testing/)
  host.evaluate = () => JSON.stringify({ ok: false, reason: "invisible", detail: "no visible geometry" })
  await assert.rejects(adapter.click(tabId, { elementId: ref }), /no visible geometry/)

  // Explicit scroll into view is reported when it happened.
  host.evaluate = () => JSON.stringify({ ok: true, x: 50, y: 60, scrolled: true })
  const moved = await adapter.move(tabId, { elementId: ref })
  assert.strictEqual(moved.elementTarget?.scrolledIntoView, true)
  assert.strictEqual(moved.events.length, 1, "a hover presses nothing")

  // Tab scoping: a reference never resolves on another tab.
  const otherTab = new FakeTab(host, "https://other.test/")
  host.tabs.push(otherTab)
  const listed2 = await adapter.list()
  const otherId = listed2.tabs.find((entry) => entry.id !== tabId)!.id
  await assert.rejects(adapter.click(otherId, { elementId: ref }), /belongs to tab/)
})

test("browser.console collects from its start onward, distinguishes kinds and releases with the tab", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  const first = await adapter.console(tabId)
  assert.strictEqual(first.retained, 0, "collection begins at the first read; nothing historical is claimed")
  assert.match(first.note, /never captured and are not claimed/)
  const session = tab.sessions.at(-1)!
  assert.ok(session.sent.some((entry) => entry.method === "Runtime.enable"), "the collector enables Runtime")
  assert.ok(session.sent.some((entry) => entry.method === "Log.enable"), "the collector enables Log")
  assert.strictEqual(session.closed, false, "the collector session stays open for continuous collection")

  session.emitEvent("Log.entryAdded", { entry: { level: "error", source: "console", text: "boom", url: "https://bench.test/" } })
  session.emitEvent("Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught", exception: { description: "Error: kaboom" } }, url: "https://bench.test/" })
  session.emitEvent("Log.entryAdded", { entry: { level: "info", source: "other", text: "network noise" } })

  const errors = await adapter.console(tabId, { level: "error", limit: 5 })
  assert.strictEqual(errors.entries.length, 2, "the level filter keeps exceptions and error console entries")
  assert.strictEqual(errors.entries[0].kind, "console")
  assert.strictEqual(errors.entries[1].kind, "exception")
  assert.strictEqual(errors.entries[0].origin, "console")
  const all = await adapter.console(tabId)
  assert.strictEqual(all.retained, 3)
  assert.strictEqual(all.entries[2].kind, "browser_error")

  const bounded = await adapter.console(tabId, { limit: 1 })
  assert.strictEqual(bounded.entries.length, 1)
  assert.strictEqual(bounded.truncated, true)

  await assert.rejects(adapter.console(tabId, { level: "verbose" as never }), /level must be/)
  await assert.rejects(adapter.console("bt-999"), BrowserNotFoundError)

  await adapter.close(tabId)
  assert.strictEqual(session.closed, true, "the collector session is released when the tab closes")
})

test("inspect and console payloads carry no conversion detail, and both are reads", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, fixtureUrl())
  host.tabs.push(tab)
  host.evaluate = () => JSON.stringify({
    url: "https://bench.test/", title: "Bench",
    viewport: { width: 1280, height: 720, devicePixelRatio: 1.8 },
    elements: [{ tag: "button", id: "toggle", text: "GO", interactive: true, disabled: false, visible: true, inViewport: true, depth: 1, inShadow: false, slotted: false, path: [{ op: "child", i: 0 }], fingerprint: "BUTTON|toggle|GO" }],
    truncated: false
  })
  const adapter = new NativeBrowserAdapter(host.asHost())
  const tool = browserTool(adapter)
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id

  const inspected = await tool.run({ operation: "inspect", tabId })
  assert.strictEqual(JSON.parse(inspected.output).ok, true)
  exposesNothing(inspected.output, "inspect payload")
  assert.ok(!/"devicePixelRatio"/.test(inspected.output), "the pixel ratio never crosses the boundary")
  assert.ok(!/"note"/.test(inspected.output), "traversal notes never cross the boundary")
  assert.match(JSON.parse(inspected.output).result.howToInteract, /Moriarty resolves/)

  const consoleResult = await tool.run({ operation: "console", tabId })
  assert.strictEqual(JSON.parse(consoleResult.output).resultType, "browser_console")
  exposesNothing(consoleResult.output, "console payload")
  assert.match(JSON.parse(consoleResult.output).result.collection, /never captured/)

  // The chained path is reduced identically.
  const chained = await tool.run({ expression: `browser.inspect({"tabId":"${tabId}"})` })
  exposesNothing(chained.output, "chained inspect")

  // Inspect and console are reads: no approval wiring required; element-targeted clicks are.
  assert.strictEqual(tool.readOnlyFor!({ operation: "inspect" }), true)
  assert.strictEqual(tool.readOnlyFor!({ operation: "console" }), true)
  const unapproved = browserTool(adapter)
  const refused = await unapproved.run({ operation: "click", tabId, elementId: "el-1" })
  assert.strictEqual(JSON.parse(refused.output).error.code, "APPROVAL_REQUIRED", "an element-targeted click is still a mutation")

  // The new methods are discoverable.
  const manual = await tool.run({ operation: "man", address: "browser.inspect" })
  assert.match(manual.output, /found/, "inspect is discoverable")
  const consoleManual = await tool.run({ operation: "man", address: "browser.console" })
  assert.match(consoleManual.output, /found/, "console is discoverable")
})

/** The fake bench telemetry: probe targets, a trace read-back that echoes the last dispatched
 *  pointer position, and the live viewport. The deterministic measurement channel calibration uses. */
const benchEvaluate = (host: FakeHost, tab: FakeTab, targets: Array<Record<string, unknown>>): void => {
  host.evaluate = (expression) => {
    if (expression.includes("__bench.targets")) return { ready: true, targets, viewport: { width: 1280, height: 720, dpr: 1 } }
    if (expression.includes("__bench.report"))
      return { ready: true, lastClick: tab.lastPointer ? { kind: "click", coordinate: `${tab.lastPointer.x.toFixed(2)}, ${tab.lastPointer.y.toFixed(2)}` } : null, viewport: { width: 1280, height: 720 } }
    if (expression.includes("visualViewport")) return { width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, visualViewport: null }
    return {}
  }
}

test("inspect separates traversal depth, the work budget and the returned limit", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://bench.example.test/"))
  let lastExpression = ""
  host.evaluate = (expression) => {
    lastExpression = expression
    return {
      url: "https://bench.example.test/", title: "bench",
      viewport: { width: 1280, height: 720, devicePixelRatio: 1 },
      elements: [{ tag: "button", ref: "el-7", text: "GO", interactive: true, disabled: false, visible: true, inViewport: true, path: [], fingerprint: "button||GO" }],
      truncated: false, visited: 12, budgetExhausted: false
    }
  }
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  await adapter.inspect(tabId, { limit: 5 })
  assert.match(lastExpression, /"depth":10/, "an unfiltered inspection keeps the shallow default depth")
  assert.match(lastExpression, /"budget":8000/, "the work budget is its own bound")
  const targeted = await adapter.inspect(tabId, { text: "GO", limit: 5 })
  assert.match(lastExpression, /"depth":24/, "a targeted search defaults deeper so nested controls are reachable")
  assert.match(lastExpression, /"budget":16000/, "a targeted search gets a larger work budget")
  assert.strictEqual(targeted.matched, 1)
  assert.strictEqual(targeted.elements[0].ref, "el-7", "the walker-issued reference is adopted unchanged")
  // Budget exhaustion is reported, not absorbed, and suppresses the pierce route.
  host.evaluate = () => ({
    url: "https://bench.example.test/", title: "bench",
    viewport: { width: 1280, height: 720 },
    elements: [], truncated: false, visited: 16000, budgetExhausted: true
  })
  const exhausted = await adapter.inspect(tabId, { text: "GO" })
  assert.strictEqual(exhausted.budgetExhausted, true)
  assert.strictEqual(exhausted.matched, 0)
  const session = host.tabs[0].sessions.at(-1)!
  assert.ok(!session.sent.some((entry) => entry.method?.startsWith("DOM.")), "an exhausted walk does not trigger the pierce route")
})

test("the CDP DOM pierce surface is tried when the page-script walker matches nothing", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://bench.example.test/"))
  host.domSurface = {
    root: {
      nodeType: 1, localName: "html", backendNodeId: 1,
      childNodes: [
        { nodeType: 1, localName: "button", backendNodeId: 2, attributes: ["id", "go"], childNodes: [{ nodeType: 3, nodeValue: "GO" }], childNodeCount: 1 }
      ]
    },
    nodes: { 2: { localName: "button", box: [100, 100, 200, 200, 200, 200, 100, 200] } }
  }
  host.evaluate = (expression) => {
    if (expression.includes("elementFromPoint")) return { found: true, tag: "button" }
    if (expression.includes("visualViewport")) return { width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, visualViewport: null }
    return { url: "https://bench.example.test/", title: "bench", viewport: { width: 1280, height: 720 }, elements: [], truncated: false, visited: 5, budgetExhausted: false }
  }
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  const inspected = await adapter.inspect(tabId, { text: "GO" })
  assert.ok(inspected.matched >= 1, "the pierce surface found what the page-script walker could not")
  assert.match(inspected.note, /pierce/)
  const button = inspected.elements.find((element) => element.tag === "button")
  assert.ok(button, "the pierce surface reported the button itself")
  const clicked = await adapter.click(tabId, { elementId: button.ref })
  assert.deepStrictEqual(clicked.events, ["mouseMoved", "mousePressed", "mouseReleased"], "the interaction used the same native dispatcher")
  const session = host.tabs[0].sessions.at(-1)!
  assert.ok(session.sent.some((entry) => entry.method === "DOM.describeNode"), "the reference resolved through the DOM agent")
  assert.ok(session.sent.some((entry) => entry.method === "DOM.getBoxModel"), "current geometry was recomputed before interaction")
  const moved = session.sent.find((entry) => entry.method === "Input.dispatchMouseEvent" && entry.params?.type === "mouseMoved")
  assert.strictEqual(moved?.params?.x, 150, "the box centre of the measured quad is the interaction point")
  assert.strictEqual(moved?.params?.y, 150)
})

test("a replaced pierce reference refuses through the DOM agent instead of resolving to the replacement", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://bench.example.test/"))
  host.domSurface = {
    root: { nodeType: 1, localName: "html", backendNodeId: 1, childNodes: [{ nodeType: 1, localName: "button", backendNodeId: 2, attributes: ["id", "go"], childNodes: [{ nodeType: 3, nodeValue: "GO" }] }] },
    nodes: { 2: { localName: "div", box: [100, 100, 200, 200, 200, 200, 100, 200] } }
  }
  host.evaluate = (expression) => {
    if (expression.includes("elementFromPoint")) return { found: true, tag: "div" }
    if (expression.includes("visualViewport")) return { width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, visualViewport: null }
    return { url: "https://bench.example.test/", title: "bench", viewport: { width: 1280, height: 720 }, elements: [], truncated: false, visited: 5, budgetExhausted: false }
  }
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const inspected = await adapter.inspect(listed.tabs[0].id, { text: "GO" })
  const button = inspected.elements.find((element) => element.tag === "button")
  assert.ok(button, "the pierce surface reported the button itself")
  await assert.rejects(adapter.click(listed.tabs[0].id, { elementId: button.ref }), /replaced/,
    "a tag mismatch through the DOM agent refuses instead of silently authorizing the replacement")
})

test("browser.calibrate measures dispatch fidelity and the transformation deterministically on bench telemetry", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, "https://bench.example.test/")
  host.tabs.push(tab)
  benchEvaluate(host, tab, [
    { id: "A", kind: "plain-button", x: 100.5, y: 200.25, width: 40, height: 30, inViewport: true },
    { id: "B", kind: "css-div", x: 500.75, y: 400.5, width: 60, height: 40, inViewport: true }
  ])
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const result = await adapter.calibrate(listed.tabs[0].id, { targets: 2 })
  assert.strictEqual(result.accuracy.cdpInput.measured, true)
  assert.strictEqual(result.accuracy.cdpInput.samples, 2)
  assert.strictEqual(result.accuracy.cdpInput.residualX, 0, "dispatch fidelity is exact on a clean transport")
  assert.strictEqual(result.accuracy.cdpInput.residualY, 0)
  assert.strictEqual(result.accuracy.transform.measured, true)
  assert.strictEqual(result.mapping?.validated, true)
  assert.strictEqual(result.mapping?.confidence, "high")
  assert.strictEqual(result.mapping?.provenance, "measured_telemetry")
  assert.strictEqual(result.samples, 2)
  assert.strictEqual(result.applied, false, "a diagnostic run promotes nothing")
  assert.ok(result.proposedSetting && result.proposedSetting.factor > 0, "the measured factor is proposed, never written")
  assert.match(result.guidance, /validated/i)
})

test("calibrate apply promotes only a validated mapping; inspect and reset manage the store", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, "https://bench.example.test/")
  host.tabs.push(tab)
  benchEvaluate(host, tab, [
    { id: "A", kind: "plain-button", x: 100.5, y: 200.25, width: 40, height: 30, inViewport: true },
    { id: "B", kind: "css-div", x: 500.75, y: 400.5, width: 60, height: 40, inViewport: true }
  ])
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  const result = await adapter.calibrate(tabId, { targets: 2, apply: true })
  assert.strictEqual(result.applied, true)
  assert.match(result.applyNote!, /coordinateScaleFactor was not written/)
  const stored = await adapter.calibrate(tabId, { inspect: true })
  assert.ok(stored.mapping && stored.mapping.validated, "the stored mapping is reported with its validity")
  const dropped = await adapter.calibrate(tabId, { reset: true })
  assert.strictEqual(dropped.reset, true)
  const after = await adapter.calibrate(tabId, { inspect: true })
  assert.strictEqual(after.mapping, undefined)
  assert.match(after.guidance, /No calibration mapping/)
})

test("an unvalidated mapping cannot be applied when dispatch fidelity is unmeasured", async () => {
  const host = new FakeHost()
  host.tabs.push(new FakeTab(host, "https://dashboard.example.test/"))
  host.evaluate = (expression) => {
    if (expression.includes("__bench.targets")) return { ready: false }
    if (expression.includes("visualViewport")) return { width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, visualViewport: null }
    return {}
  }
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const result = await adapter.calibrate(listed.tabs[0].id, { apply: true })
  assert.strictEqual(result.applied, false)
  assert.match(result.applyNote!, /unvalidated/)
  assert.strictEqual(result.mapping?.validated, false)
  assert.match(result.mapping!.validationReason!, /dispatch fidelity is unmeasured/)
  assert.strictEqual(result.accuracy.transform.measured, true, "the transformation is still measurable without bench telemetry")
})

test("model-assisted visual targeting runs only on the isolated surface with bounded attempts", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, "https://bench.example.test/")
  host.tabs.push(tab)
  benchEvaluate(host, tab, [
    { id: "A", kind: "plain-button", x: 100.5, y: 200.25, width: 40, height: 30, inViewport: true },
    { id: "B", kind: "css-div", x: 500.75, y: 400.5, width: 60, height: 40, inViewport: true }
  ])
  let calls = 0
  const adapter = new NativeBrowserAdapter(host.asHost(), {
    calibrationInference: async (request) => {
      calls++
      assert.deepStrictEqual(Object.keys(request).sort(), ["imageData", "question", "targetDescription"], "the isolated surface receives only the bounded request shape")
      return { x: 100, y: 200 }
    }
  })
  const listed = await adapter.list()
  const result = await adapter.calibrate(listed.tabs[0].id, { targets: 2, classC: true })
  assert.strictEqual(result.accuracy.visualTargeting.measured, true)
  assert.ok(calls <= 3, "attempts are bounded by the adapter, not by the surface")
  assert.ok((result.accuracy.visualTargeting.hits ?? 0) >= 1, "a candidate that maps onto its target scores as a hit")
  const plain = new NativeBrowserAdapter(host.asHost())
  const without = await plain.calibrate(listed.tabs[0].id, { classC: true })
  assert.strictEqual(without.accuracy.visualTargeting.measured, false)
  assert.match(without.accuracy.visualTargeting.note!, /no isolated inference surface/)
})

test("calibrate samples only in-viewport targets; out-of-viewport centres are excluded", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, "https://bench.example.test/")
  host.tabs.push(tab)
  benchEvaluate(host, tab, [
    { id: "A", kind: "plain-button", x: 100.5, y: 200.25, width: 40, height: 30, inViewport: true },
    { id: "B", kind: "css-div", x: 500.75, y: 400.5, width: 60, height: 40, inViewport: true },
    { id: "C", kind: "css-span", x: 300.25, y: 150.75, width: 50, height: 35, inViewport: true },
    { id: "D", kind: "disabled-control", x: 300, y: 1412, width: 40, height: 30, inViewport: false }
  ])
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const result = await adapter.calibrate(listed.tabs[0].id, { targets: 4 })
  assert.strictEqual(result.samples, 3, "the out-of-viewport target is excluded from sampling")
  assert.strictEqual(result.accuracy.cdpInput.samples, 3)
  assert.strictEqual(result.accuracy.cdpInput.residualX, 0, "clean transport gives exact residuals on the sampled targets")
  assert.strictEqual(result.mapping?.validated, true)
})

test("persistent coordinate divergence invalidates the mapping and reports the tab needs reopening", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, "https://bench.example.test/")
  host.tabs.push(tab)
  benchEvaluate(host, tab, [
    { id: "A", kind: "plain-button", x: 100, y: 200, width: 40, height: 30, inViewport: true },
    { id: "B", kind: "css-div", x: 500, y: 400, width: 60, height: 40, inViewport: true },
    { id: "C", kind: "css-span", x: 900, y: 300, width: 50, height: 35, inViewport: true }
  ])
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  // A clean surface stores a validated mapping first.
  const clean = await adapter.calibrate(tabId, { targets: 3, apply: true })
  assert.strictEqual(clean.applied, true, "a clean surface stores a validated mapping")
  // The host input surface now diverges: dispatched coordinates are observed scaled by 1.2.
  host.coordinateScale = 1.2
  const diverged = await adapter.calibrate(tabId, { targets: 3, apply: true })
  assert.strictEqual(diverged.reopenRequired, true, "persistent divergence reports the tab needs reopening")
  assert.strictEqual(diverged.invalidated, true, "the stored mapping was invalidated by the divergence")
  assert.strictEqual(diverged.applied, false, "a diverged surface applies nothing")
  assert.match(diverged.guidance!, /reopen/i)
  assert.match(diverged.divergenceNote!, /persistent coordinate divergence/)
  assert.match(diverged.applyNote!, /divergence/)
  const stored = await adapter.calibrate(tabId, { inspect: true })
  assert.strictEqual(stored.mapping, undefined, "the invalidated mapping is gone from the store")
})

test("an applied calibration mapping is preferred for image-space targeting while its signature matches", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, "https://bench.example.test/")
  host.tabs.push(tab)
  benchEvaluate(host, tab, [
    { id: "A", kind: "plain-button", x: 100.5, y: 200.25, width: 40, height: 30, inViewport: true },
    { id: "B", kind: "css-div", x: 500.75, y: 400.5, width: 60, height: 40, inViewport: true }
  ])
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  await adapter.calibrate(tabId, { targets: 2, apply: true })
  const captured = await adapter.screenshot(tabId)
  await adapter.click(tabId, { x: 300, y: 400, coordinateSpace: "image", captureHash: captured.image.contentHash })
  assert.strictEqual(adapter.coordinateDiagnostics(tabId).at(-1)?.resolution.source, "calibrated", "the applied mapping is the authoritative per-tab source while valid")
  // Emulation changes the geometry: the signature no longer matches and the measured
  // capture mapping takes over instead of the stale calibration mapping.
  await adapter.viewport(tabId, { width: 1000, height: 800 })
  const again = await adapter.screenshot(tabId)
  await adapter.click(tabId, { x: 250, y: 300, coordinateSpace: "image", captureHash: again.image.contentHash })
  assert.strictEqual(adapter.coordinateDiagnostics(tabId).at(-1)?.resolution.source, "measured_capture")
})

test("the serialized calibration payload carries no mapping numbers; diagnostic needs no approval, apply does", async () => {
  const host = new FakeHost()
  const tab = new FakeTab(host, "https://bench.example.test/")
  host.tabs.push(tab)
  benchEvaluate(host, tab, [{ id: "A", kind: "plain-button", x: 100.5, y: 200.25, width: 40, height: 30, inViewport: true }])
  const adapter = new NativeBrowserAdapter(host.asHost())
  const listed = await adapter.list()
  const tabId = listed.tabs[0].id
  const tool = browserTool(adapter)
  assert.strictEqual(tool.readOnlyFor?.({ operation: "calibrate" }), true, "a diagnostic calibration is a read")
  assert.strictEqual(tool.readOnlyFor?.({ operation: "calibrate", apply: true }), false, "applying a mapping is a mutation")
  const diagnostic = await tool.run({ operation: "calibrate", tabId, targets: 1 })
  assert.notStrictEqual(diagnostic.failed, true)
  const text = JSON.stringify(diagnostic.output)
  for (const hidden of ["scaleX", "scaleY", "scale", "scaleFactor", "pixelsPerCssX", "devicePixelRatio"])
    assert.ok(!text.includes(`"${hidden}"`), `the serialized payload carries no ${hidden}`)
  const parsed = JSON.parse(diagnostic.output)
  assert.strictEqual(parsed.resultType, "browser_calibration")
  assert.ok(typeof parsed.result.guidance === "string", "the guidance travels with the result")
  const unapproved = await tool.run({ operation: "calibrate", tabId, apply: true })
  assert.strictEqual(unapproved.failed, true)
  assert.match(unapproved.output, /APPROVAL_REQUIRED/)
  const approved = browserTool(adapter, { approve: async () => true })
  const applied = await approved.run({ operation: "calibrate", tabId, apply: true, targets: 1 })
  assert.notStrictEqual(applied.failed, true)
  const appliedParsed = JSON.parse(applied.output)
  assert.strictEqual(appliedParsed.resultType, "browser_calibration")
  assert.strictEqual(appliedParsed.result.applied, true)
})

test("the structural path replay resolves an element at any depth, not only under the document root", async () => {
  // The live defect this corrects: the walker records documentElement with an empty path, so
  // replay must start there; starting at the document was off by one step and refused every
  // element below the document root.
  const { JSDOM } = await import("jsdom")
  const dom = new JSDOM("<!doctype html><html><head><title>t</title></head><body><main><button id=\"go\">GO</button></main></body></html>", { runScripts: "dangerously" })
  const window = dom.window
  const inspected = JSON.parse(window.eval(inspectScript({ limit: 50, depth: 10, budget: 8000, refBase: 1, maxText: 160, geometry: false, styles: false, filters: { text: "GO" } })) as string)
  const button = (inspected.elements as Array<Record<string, unknown>>).find((entry) => entry.tag === "button")
  assert.ok(button, "the walker found the button")
  assert.ok(Array.isArray(button.path) && (button.path as unknown[]).length >= 3, "the button's path carries its descent steps")
  const element = window.document.getElementById("go")!
  element.getBoundingClientRect = () => ({ x: 10, y: 10, width: 100, height: 40, top: 10, left: 10, right: 110, bottom: 50, toJSON: () => ({}) }) as DOMRect
  ;(window.document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = () => element
  const resolved = JSON.parse(window.eval(elementResolveScript({ ref: String(button.ref), path: button.path as ElementPathStep[], fingerprint: String(button.fingerprint), url: window.location.href, tag: "button" })) as string) as { ok?: boolean; reason?: string }
  assert.strictEqual(resolved.ok, true, `the reference resolves at its depth (got ${resolved.reason ?? "ok"})`)
  dom.window.close()
})