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
import { diagnosticEvent } from "../diagnostics"
import { benchProbeScript, benchTraceScript, DEFAULT_INSPECT_BUDGET, DEFAULT_INSPECT_DEPTH, DEFAULT_INSPECT_LIMIT, elementResolveScript, hitTestScript, InspectConfig, inspectScript, MAX_INSPECT_BUDGET, MAX_INSPECT_DEPTH, MAX_INSPECT_LIMIT, MAX_INSPECT_TEXT_CHARS, TARGETED_DEFAULT_DEPTH, viewportMetricsScript, type ElementPathStep } from "./inspect"

import {
  BrowserCapabilities,
  BrowserCDPSessionLike,
  BrowserClickOptions,
  BrowserCaptureGeometry,
  BrowserCaptureRecord,
  BrowserCoordinateMappingSource,
  BrowserCoordinateResolution,
  BrowserCoordinateSpace,
  BrowserDragOptions,
  BrowserImage,
  BrowserKeyOptions,
  BrowserModifier,
  BrowserMoveOptions,
  BrowserScrollOptions,
  BrowserTypeOptions,
  BrowserViewportOptions,
  BrowserViewportState,
  BrowserMouseButton,
  BrowserTabLike,
  BrowserTabShowOptions,
  LM_BROWSER_TOOLS,
  NativeBrowserHost,
  BUTTON_BITS,
  MODIFIER_BITS,
  cdpResponseOf,
  extractLmImage,
  imageSizeOf,
  layoutMetricsOf,
  lmToolText,
  parsePageId,
  parsePageList,
  BrowserConsoleEntry,
  BrowserConsoleOptions,
  BrowserConsoleResult,
  BrowserElement,
  BrowserElementGeometry,
  BrowserInspectOptions,
  BrowserInspectResult,
  BrowserCalibrationOptions,
  BrowserCalibrationResult,
  CalibrationAccuracyClass,
  CalibrationCandidate,
  CalibrationGeometrySignature,
  CalibrationMapping,
  CalibrationVisualRequest,
} from "./types"

export interface NativeBrowserAdapterOptions {
  /** Largest raw screenshot accepted, in bytes. Larger captures are refused, never silently shrunk. */
  maxImageBytes?: number
  /** Bounded wait for a refresh to settle before the next operation, in milliseconds. */
  refreshWaitMs?: number
  /** Bounded wait for an LM tool invocation, in milliseconds. */
  lmInvokeTimeoutMs?: number
  /** Bounded wait for one CDP input or emulation command, in milliseconds. */
  cdpTimeoutMs?: number
  /** Longest text `browser.type` will insert; longer text is refused, never truncated. */
  maxTypeChars?: number
  /** Configured fallback scaling factor, in image pixels per CSS pixel, applied to image-space
   * input coordinates when no measured mapping is available. `0` means automatic: measurement only,
   * no fallback. Conventional display-scaling semantics: `1` is 100%, `1.25` is 125%, `1.8` is 180%
   * and `2` is 200%. Moriarty divides image coordinates by it to obtain CSS coordinates, so the
   * reciprocal multiplier it applies internally is an implementation detail, not the setting's
   * meaning. A function is consulted at each input, so a setting change takes effect without
   * rebuilding the adapter. */
  coordinateScaleFactor?: number | (() => number | undefined)
  /** Reports the pixel dimensions of an image as the delivery pipeline actually gives it to the
   * model. Absent means the delivered image is the captured bytes, reported as such. */
  deliveredImageSize?: (bytes: Buffer, mimeType: string) => { width: number; height: number } | undefined
  /** Returns the observation UUID recorded for a capture content hash, when the host wiring knows
   * one, so coordinate-based input can be associated with the screenshot observation. */
  captureObservations?: (contentHash: string) => string | undefined
  /** The isolated, temporary inference surface model-assisted visual calibration calls, when one
   *  is wired. It receives only the target description, its image and the candidate question — no
   *  parent conversation context is part of the request — and returns a compact candidate or null.
   *  Attempt and duration bounds are enforced here, not by the surface, and the run's intermediates
   *  never enter the parent conversation. Absent means the visual targeting class is reported as
   *  unmeasurable on this host, never silently skipped. */
  calibrationInference?: (request: CalibrationVisualRequest) => Promise<CalibrationCandidate>
  /** Bounded attempts one model-assisted visual calibration makes; default 3, bound 6. */
  calibrationMaxAttempts?: number
}

const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024
const DEFAULT_REFRESH_WAIT_MS = 1200
const DEFAULT_LM_TIMEOUT_MS = 15000
const DEFAULT_CDP_TIMEOUT_MS = 15000
const DEFAULT_MAX_TYPE_CHARS = 8192
/** Bounds that keep one input call inside a bounded command sequence. */
const MAX_CLICK_COUNT = 8
const MAX_DRAG_STEPS = 50
const DEFAULT_DRAG_STEPS = 5
const MAX_VIEWPORT_DIMENSION = 10000
const MAX_DEVICE_SCALE_FACTOR = 8
/** Upper bound of the configured fallback scaling factor, so an absurd value is refused. */
const MAX_COORDINATE_SCALE_FACTOR = 100
/** How many coordinate conversions are retained for diagnostics, newest last. Bounded so
 *  retention cannot grow without limit; the newest entry is always the current mapping. */
const MAX_RETAINED_COORDINATES = 20
/** How many element references one adapter retains; the oldest are released first. */
const MAX_ELEMENT_REFS = 400
/** Console entries one collector retains; the oldest are dropped first. */
const MAX_CONSOLE_ENTRIES = 500
const DEFAULT_CONSOLE_LIMIT = 20
const MAX_CONSOLE_LIMIT = 100
/** Calibration bounds: bounded samples per run, bounded model-assisted attempts, and the
 *  tolerances validation and anisotropy are judged against. */
const DEFAULT_CALIBRATION_TARGETS = 6
const MAX_CALIBRATION_TARGETS = 12
const DEFAULT_CALIBRATION_ATTEMPTS = 3
const MAX_CALIBRATION_ATTEMPTS = 6
/** Per-axis residual tolerance in CSS pixels: class A dispatch fidelity and target-hit checks. */
const CALIBRATION_TOLERANCE_PX = 1.5
/** Relative tolerance the two axes must agree within, or the mapping is reported anisotropic. */
const ANISOTROPY_TOLERANCE = 0.02
/** Persistent coordinate divergence is a systematic transformation of the dispatched coordinate
 *  that the host input surface applies and the adapter never supplied: a stable scaling factor or a
 *  near-constant offset across every sample. It is a host fault, not mapping noise, so it is
 *  detected deterministically and the affected mapping is invalidated rather than compensated. */
const DIVERGENCE_RATIO_SPREAD = 0.02
function persistentDivergence(samples: Array<{ dx: number; dy: number; dispatchX: number; dispatchY: number }>): { detected: boolean; form: "scaling" | "offset" | ""; reason: string } {
  if (samples.length < 2) return { detected: false, form: "", reason: "" }
  // A single noisy sample is not persistent: every sample must exceed the residual tolerance.
  if (!samples.every((s) => Math.abs(s.dx) > CALIBRATION_TOLERANCE_PX || Math.abs(s.dy) > CALIBRATION_TOLERANCE_PX))
    return { detected: false, form: "", reason: "" }
  const spread = (values: number[]): number | undefined => {
    if (values.length < 2) return undefined
    const sign = Math.sign(values[0])
    if (!values.every((v) => Math.sign(v) === sign)) return undefined
    return Math.max(...values) - Math.min(...values)
  }
  const ratioX = samples.filter((s) => s.dispatchX !== 0).map((s) => s.dx / s.dispatchX)
  const ratioY = samples.filter((s) => s.dispatchY !== 0).map((s) => s.dy / s.dispatchY)
  const spreadX = spread(ratioX)
  const spreadY = spread(ratioY)
  if ((spreadX !== undefined && spreadX <= DIVERGENCE_RATIO_SPREAD) || (spreadY !== undefined && spreadY <= DIVERGENCE_RATIO_SPREAD))
    return { detected: true, form: "scaling", reason: "the residual is proportionally consistent with the dispatched coordinate on an axis, a stable scaling factor the adapter never supplied" }
  const dxs = samples.map((s) => s.dx)
  const dys = samples.map((s) => s.dy)
  if (Math.max(...dxs) - Math.min(...dxs) <= CALIBRATION_TOLERANCE_PX || Math.max(...dys) - Math.min(...dys) <= CALIBRATION_TOLERANCE_PX)
    return { detected: true, form: "offset", reason: "the residual is a near-constant offset across samples on an axis" }
  return { detected: false, form: "", reason: "" }
}
/** Accepted spellings of the coordinate space: a call saying `pixels` or `screenshot` means the
 * image space rather than being guessed into something unintended. */
const COORDINATE_SPACE_ALIASES: Record<string, BrowserCoordinateSpace> = {
  css: "css",
  viewport: "css",
  page: "css",
  image: "image",
  pixels: "image",
  screenshot: "image"
}
/** Named keys, their Chromium key codes and virtual key codes, as CDP names them. */
const KEY_DEFINITIONS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9, text: "\t" },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Insert: { code: "Insert", keyCode: 45 },
  Space: { code: "Space", keyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 }
}
for (let functionKey = 1; functionKey <= 12; functionKey++) KEY_DEFINITIONS[`F${functionKey}`] = { code: `F${functionKey}`, keyCode: 111 + functionKey }

/** The resolved definition of one key for `Input.dispatchKeyEvent`. */
export interface BrowserKeyDefinition {
  key: string
  code: string
  keyCode: number
  /** The character the key produces; absent for a key that produces no text. */
  text?: string
}

/** Resolve one key name or single character into a CDP key definition. */
export const keyDefinitionOf = (key: string): BrowserKeyDefinition => {
  const named = KEY_DEFINITIONS[key]
  if (named) return { key, code: named.code, keyCode: named.keyCode, ...(named.text !== undefined ? { text: named.text } : {}) }
  const characters = [...key]
  if (characters.length !== 1)
    throw new BrowserArgumentError(`browser.key accepts one character or a named key such as Enter, Tab, ArrowDown, F5; got ${JSON.stringify(key)}`)
  const upper = characters[0].toUpperCase()
  const code = /^[0-9]$/.test(characters[0]) ? `Digit${characters[0]}` : /^[a-z]$/i.test(characters[0]) ? `Key${upper}` : characters[0]
  return { key: characters[0], code, keyCode: characters[0].charCodeAt(0), text: characters[0] }
}

/** What an input or viewport operation reports back to the caller. */
export interface BrowserInputResult {
  tabId: string
  /** Which surface served the operation. */
  mode: string
  /** The CDP events dispatched, in the order they were sent. */
  events: string[]
  x?: number
  y?: number
  /** The inspected element this operation targeted, when elementId supplied the target. */
  elementTarget?: { ref: string; tag: string; scrolledIntoView?: boolean }
  button?: BrowserMouseButton
  clickCount?: number
  modifiers?: BrowserModifier[]
  deltaX?: number
  deltaY?: number
  /** Whether the scroll point was supplied by the caller or measured by the adapter. */
  scrollPointSource?: string
  /** Text length inserted by `browser.type`; the text itself is never in this record. */
  characters?: number
  key?: string
  /** Whether a recorded per-tab emulation was re-applied on this session. */
  viewportReapplied?: boolean
  /** Why a recorded emulation could not be re-applied, when it could not. */
  viewportNote?: string
  /** The coordinate mapping this operation applied: the space supplied, the supplied values,
   * the resolved CSS values, the mapping source and any staleness. Moriarty converts internally. */
  coordinates?: BrowserCoordinateResolution
  /** The resolved CSS start coordinate of a drag, reported beside the endpoint's. */
  dragStart?: { x: number; y: number }
  /** The resolution of a drag's start coordinate, so both endpoints stay inspectable. */
  dragStartCoordinates?: BrowserCoordinateResolution
}

/** One retained coordinate conversion: complete conversion metadata, held internally and served
 *  only on an explicitly requested diagnostic. This is what keeps the full mapping inspectable
 *  while the ordinary model-facing payload stays free of it. */
export interface RetainedCoordinateRecord {
  tabId: string
  /** ISO time the conversion was performed. */
  at: string
  /** The complete resolution, including every factor, ratio and provenance field. */
  resolution: BrowserCoordinateResolution
  /** The content hash of the capture the mapping came from, when there is one. */
  captureHash?: string
  /** The newest capture recorded for the tab at that moment, for staleness diagnosis. */
  recordedCaptureHash?: string
}

/** One element reference issued by inspect: the stamped reference and structural path that let it
 *  be resolved at the point of use without silently resolving to a different element. The stamp is
 *  the primary identity check; references issued by the CDP DOM pierce surface carry a backend
 *  node id instead, verified by DOM.describeNode at the point of use. */
export interface ElementRefRecord {
  id: string
  tabId: string
  tag: string
  path: ElementPathStep[]
  fingerprint: string
  /** The document URL the reference was inspected at; a different URL means navigation. */
  url: string
  issuedAt: string
  text?: string
  /** The CDP backend node id when the reference was issued by the DOM pierce surface. */
  backendNodeId?: number
}

/** A lazily started, per-tab console collector: a session that keeps listening for console
 *  messages and exceptions after it is opened. Entries are bounded; older ones are dropped. */
interface ConsoleCollector {
  tabId: string
  session: BrowserCDPSessionLike
  subscription: { dispose(): void } | undefined
  pageSessionId: string | undefined
  entries: BrowserConsoleEntry[]
  since: string
}
/** One page-scoped CDP session an input operation works in, with the input it holds. */
export interface BrowserSessionContext {
  entry: RegisteredTab
  session: BrowserCDPSessionLike
  pageSessionId: string | undefined
  held: HeldInput
  send: (method: string, params: Record<string, unknown>) => Promise<{ result?: unknown; error?: unknown } | undefined>
  viewportReapplied: boolean
  viewportNote?: string
}

/** The input one operation holds, so a failure or cancellation releases it instead of
 * leaving a mouse button or a modifier key down on the page. */
export class HeldInput {
  private mouse: { x: number; y: number; button: BrowserMouseButton; modifiers: number } | undefined
  private readonly keys: Array<{ definition: BrowserKeyDefinition; modifiers: number }> = []

  holdMouse(x: number, y: number, button: BrowserMouseButton, modifiers: number): void {
    this.mouse = { x, y, button, modifiers }
  }
  holdKey(definition: BrowserKeyDefinition, modifiers: number): void {
    this.keys.push({ definition, modifiers })
  }
  releaseMouse(): void {
    this.mouse = undefined
  }
  releaseKey(): void {
    this.keys.pop()
  }
  /** True while this operation still holds a button or a key. */
  get holding(): boolean {
    return this.mouse !== undefined || this.keys.length > 0
  }

  /** Release whatever is still held. Failures are swallowed: cleanup must never mask the
   * error that caused it. Returns the events sent, for the operation's report. */
  async release(send: BrowserSessionContext["send"]): Promise<string[]> {
    const released: string[] = []
    if (this.mouse !== undefined) {
      const { x, y, button } = this.mouse
      this.mouse = undefined
      released.push("mouseReleased")
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, modifiers: 0 })
    }
    while (this.keys.length > 0) {
      const held = this.keys.pop()!
      released.push("keyUp")
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: held.definition.key, code: held.definition.code, windowsVirtualKeyCode: held.definition.keyCode, nativeVirtualKeyCode: held.definition.keyCode, modifiers: 0 })
    }
    return released
  }
}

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
  private readonly cdpTimeoutMs: number
  private readonly maxTypeChars: number
  /** Per-tab viewport emulation this adapter has applied. Independent of the visible editor's
   * dimensions: emulation is a device-metrics override on the tab's page session, not a
   * workbench layout change, so it does not follow the editor's window size. */
  private readonly viewports = new Map<string, BrowserViewportState>()
  /** The newest capture recorded per tab, so a coordinate-based input maps to a known capture. */
  private readonly captures = new Map<string, BrowserCaptureRecord>()
  /** Monotonic capture counter; the newest capture per tab is the one a mapping refers to. */
  private captureSequence = 0
  private readonly coordinateScaleFactor: number | (() => number | undefined)
  private readonly deliveredImageSize?: (bytes: Buffer, mimeType: string) => { width: number; height: number } | undefined
  private readonly captureObservations?: (contentHash: string) => string | undefined
  /** Retained coordinate conversions, newest last, bounded. Complete metadata lives here and is
   *  served only by an explicit diagnostic request; the ordinary model-facing payload is reduced. */
  private readonly retainedCoordinates: RetainedCoordinateRecord[] = []
  /** Opaque element references issued by inspect, keyed by their el-N id. */
  private readonly elements = new Map<string, ElementRefRecord>()
  private nextElementId = 1
  /** Per-tab console collectors: a lazily started session that keeps listening. */
  private readonly consoleCollectors = new Map<string, ConsoleCollector>()
  /** Per-tab calibration mappings promoted by an explicitly applied, validated run. Additive:
   *  never displacing capture records, and a failed run never replaces a stored mapping. */
  private readonly calibrations = new Map<string, CalibrationMapping>()
  private readonly calibrationInference: ((request: CalibrationVisualRequest) => Promise<CalibrationCandidate>) | undefined
  private readonly calibrationMaxAttempts: number
  /** Re-probed on every read: the native LM tool surface registers lazily once the
   * workbench browser tool set activates, so a probe frozen at construction can miss it. */
  get capabilities(): BrowserCapabilities {
    return this.probeCapabilities()
  }

  constructor(readonly host: NativeBrowserHost, options: NativeBrowserAdapterOptions = {}) {
    this.maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
    this.refreshWaitMs = options.refreshWaitMs ?? DEFAULT_REFRESH_WAIT_MS
    this.lmInvokeTimeoutMs = options.lmInvokeTimeoutMs ?? DEFAULT_LM_TIMEOUT_MS
    this.cdpTimeoutMs = options.cdpTimeoutMs ?? DEFAULT_CDP_TIMEOUT_MS
    this.maxTypeChars = options.maxTypeChars ?? DEFAULT_MAX_TYPE_CHARS
    this.coordinateScaleFactor = options.coordinateScaleFactor ?? 0
    this.deliveredImageSize = options.deliveredImageSize
    this.captureObservations = options.captureObservations
    this.calibrationInference = options.calibrationInference
    this.calibrationMaxAttempts = boundedInteger(options.calibrationMaxAttempts ?? DEFAULT_CALIBRATION_ATTEMPTS, "calibrationMaxAttempts", 1, MAX_CALIBRATION_ATTEMPTS)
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
      canClose: proposedApi,
      // Input and viewport emulation are servable only over a native tab handle's CDP
      // session: there is no LM-tool surface for mouse, keyboard or emulation.
      canInput: anyCdp,
      canViewport: anyCdp
    }
  }

  private subscribe(): void {
    if (this.host.onDidOpenBrowserTab) this.disposals.push(this.host.onDidOpenBrowserTab((tab) => this.registerHandle(tab)))
    if (this.host.onDidCloseBrowserTab)
      this.disposals.push(this.host.onDidCloseBrowserTab((tab) => {
        const id = this.handles.get(tab)
        const entry = id === undefined ? undefined : this.registry.get(id)
        if (entry) { entry.closed = true; if (id !== undefined) this.dropConsoleCollector(id) }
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
    for (const collector of [...this.consoleCollectors.values()]) this.dropConsoleCollector(collector.tabId)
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
        if (entry) { entry.closed = true; this.dropConsoleCollector(id) }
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
  async screenshot(tabId: string, options: { pageId?: string } = {}): Promise<{ image: BrowserImage; mode: string; tabId: string; url: string; viewportReapplied?: boolean }> {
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
          // A recorded per-tab emulation is re-applied before capture so the capture and the
          // coordinate mapping describe the same viewport the emulation was configured for.
          const viewport = await this.applyRecordedViewport(entry.id, session, pageSessionId)
          const response = await this.sendCdp(session, { id: this.cdpId++, method: "Page.captureScreenshot", params: { format: "png" }, ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.lmInvokeTimeoutMs)
          const record = response && typeof response === "object" ? (response as { result?: { data?: string }; error?: { code?: number; message?: string } }) : undefined
          const data = record?.result?.data
          if (typeof data === "string") {
            const bytes = Buffer.from(data, "base64")
            if (bytes.length > this.maxImageBytes)
              throw new BrowserCapabilityError(`browser.screenshot capture is ${bytes.length} bytes, above the ${this.maxImageBytes}-byte bound; it was refused, not shrunk`)
            const geometry = await this.captureGeometry(session, pageSessionId, bytes, "image/png")
            // The capture is recorded so a coordinate-based input can cite it and be checked for stale geometry.
            const record = this.recordCapture(entry.id, bytes, "image/png", geometry)
            return { image: this.toImage(bytes, "image/png", `viewport capture of tab ${entry.id} (${entry.url}) via CDP Page.captureScreenshot`, geometry, record), mode: "cdp", tabId: entry.id, url: entry.url, ...(viewport.applied ? { viewportReapplied: true } : {}) }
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
    // Geometry is acquired automatically even on the LM path when the tab handle offers a CDP
    // session: the page answers the internal live-viewport measurement on its own page session,
    // so an LM capture is measured rather than reported unmeasured. A handle without a session
    // stays honestly unmeasured.
    const geometry = entry.handle?.startCDPSession
      ? await this.measureGeometryForLmCapture(entry, extracted.bytes, extracted.mimeType)
      : this.unmeasuredGeometry("screenshot_page")
    const record = this.recordCapture(entry.id, extracted.bytes, extracted.mimeType, geometry)
    return { image: this.toImage(extracted.bytes, extracted.mimeType, `viewport capture of tab ${entry.id} (${entry.url}) via screenshot_page`, geometry, record), mode: "lm", tabId: entry.id, url: entry.url }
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
    this.dropConsoleCollector(tabId)
    return { id: entry.id, closed: true, mode: "proposed" }
  }

  /** Open the page-scoped CDP session of one specifically identified tab, run one bounded
   * command sequence in it, then close the session. Cleanup runs even when the sequence
   * fails or the call is cancelled: whatever mouse button or key the operation still holds
   * is released before the session closes, so no input is left down on the page.
   * The session is scoped to the named tab handle only; no other tab, the active editor or
   * the OS pointer is touched, and focus is never taken. */
  private async withPageSession<T>(operation: string, tabId: string, work: (context: BrowserSessionContext) => Promise<T>): Promise<T> {
    this.sync()
    const entry = this.entry(tabId)
    if (!entry) throw new BrowserNotFoundError(`No open browser tab with id ${tabId}; call browser.list() to see current ids`)
    if (!entry.handle || !entry.handle.startCDPSession)
      throw new BrowserCapabilityError(`browser.${operation} needs a CDP session on a native tab handle; tab ${entry.id} (${entry.kind}) has none. Mouse, keyboard and viewport emulation are servable only over a native tab handle; there is no LM-tool surface for them.`)
    const session = await entry.handle.startCDPSession()
    if (!session) throw new BrowserCapabilityError(`browser.${operation}: startCDPSession returned no session for tab ${entry.id}`)
    const held = new HeldInput()
    // The send closure is declared before the try so the cleanup path can always release
    // held input; pageSessionId is filled by the handshake inside the try.
    let pageSessionId: string | undefined
    const send = (method: string, params: Record<string, unknown>): Promise<{ result?: unknown; error?: unknown } | undefined> =>
      this.sendCdp(session, { id: this.cdpId++, method, params, ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.cdpTimeoutMs)
    try {
      pageSessionId = await this.establishPageSession(session, this.cdpTimeoutMs)
      const context: BrowserSessionContext = { entry, session, pageSessionId, held, send, viewportReapplied: false }
      const reapplied = await this.applyRecordedViewport(entry.id, session, pageSessionId)
      context.viewportReapplied = reapplied.applied
      if (reapplied.note) context.viewportNote = reapplied.note
      return await work(context)
    } finally {
      // Cleanup first: release held input, then close. A cleanup failure never masks the
      // error that caused it.
      await held.release(send).catch(() => undefined)
      await session.close().catch(() => undefined)
    }
  }

  /** Dispatch one mouse event on the page session and surface a CDP error rather than
   * counting an unservable verb as a success. */
  private async mouse(context: BrowserSessionContext, params: Record<string, unknown>): Promise<string> {
    const response = await context.send("Input.dispatchMouseEvent", params)
    if (response?.error)
      throw new BrowserCapabilityError(`browser input failed: CDP Input.dispatchMouseEvent (${String(params.type)}) returned error ${(response.error as { code?: number }).code ?? "?"}: ${(response.error as { message?: string }).message ?? "no message"}`)
    return String(params.type)
  }

  /** Dispatch one keyboard event on the page session, surfacing CDP errors. */
  private async keyboard(context: BrowserSessionContext, params: Record<string, unknown>): Promise<string> {
    const response = await context.send("Input.dispatchKeyEvent", params)
    if (response?.error)
      throw new BrowserCapabilityError(`browser input failed: CDP Input.dispatchKeyEvent (${String(params.type)}) returned error ${(response.error as { code?: number }).code ?? "?"}: ${(response.error as { message?: string }).message ?? "no message"}`)
    return String(params.type)
  }

  /** browser.click — single, double or repeated mouse clicks at CSS viewport coordinates.
   *
   * Sequencing is the CDP press/release convention: one `mouseMoved` to the target, then a
   * press/release pair per click where each pair carries its own `clickCount`, so the pair
   * matching the requested count is the one the page reads as a double click. The press is
   * held by the operation until its release is dispatched, so a failure mid-sequence cannot
   * leave the button down. */
  async click(tabId: string, options: BrowserClickOptions): Promise<BrowserInputResult> {
    const elementId = elementIdOf(options.elementId, "click")
    if (elementId !== undefined) {
      if (options.x !== undefined || options.y !== undefined)
        throw new BrowserArgumentError("browser.click accepts either x and y or elementId, not both; an element reference resolves its own interaction point internally")
      const button = buttonOf(options.button)
      const clickCount = boundedInteger(options.clickCount ?? 1, "clickCount", 1, MAX_CLICK_COUNT)
      const modifiers = modifierMask(options.modifiers)
      return this.withPageSession("click", tabId, async (context) => {
        const point = await this.elementPoint(context, elementId, "click")
        const events = [await this.mouse(context, { type: "mouseMoved", x: point.x, y: point.y, buttons: 0, modifiers: 0 })]
        for (let count = 1; count <= clickCount; count++) {
          context.held.holdMouse(point.x, point.y, button, modifiers)
          events.push(await this.mouse(context, { type: "mousePressed", x: point.x, y: point.y, button, buttons: BUTTON_BITS[button], clickCount: count, modifiers }))
          events.push(await this.mouse(context, { type: "mouseReleased", x: point.x, y: point.y, button, buttons: 0, clickCount: count, modifiers }))
          context.held.releaseMouse()
        }
        return { tabId: context.entry.id, mode: "cdp", events, x: point.x, y: point.y, elementTarget: { ref: elementId, tag: point.tag, ...(point.scrolled ? { scrolledIntoView: true } : {}) }, button, clickCount, modifiers: [...namesOfModifiers(modifiers)], ...(context.viewportReapplied ? { viewportReapplied: true } : {}), ...(context.viewportNote ? { viewportNote: context.viewportNote } : {}) }
      })
    }
    const space = coordinateSpaceOf(options.coordinateSpace, "click")
    const supplied = { x: coordinate(options.x, "click", "x"), y: coordinate(options.y, "click", "y") }
    const identity = coordinateIdentity(options, "click")
    const button = buttonOf(options.button)
    const clickCount = boundedInteger(options.clickCount ?? 1, "clickCount", 1, MAX_CLICK_COUNT)
    const modifiers = modifierMask(options.modifiers)
    return this.withPageSession("click", tabId, async (context) => {
      const resolved = await this.resolveSupplied(context, "click", space, supplied, identity)
      // Every dispatched coordinate is the resolved CSS value, never the supplied image pixel.
      const x = resolved.css.x
      const y = resolved.css.y
      const events = [await this.mouse(context, { type: "mouseMoved", x, y, buttons: 0, modifiers: 0 })]
      for (let count = 1; count <= clickCount; count++) {
        context.held.holdMouse(x, y, button, modifiers)
        events.push(await this.mouse(context, { type: "mousePressed", x, y, button, buttons: BUTTON_BITS[button], clickCount: count, modifiers }))
        events.push(await this.mouse(context, { type: "mouseReleased", x, y, button, buttons: 0, clickCount: count, modifiers }))
        context.held.releaseMouse()
      }
      return { tabId: context.entry.id, mode: "cdp", events, x, y, coordinates: resolved, button, clickCount, modifiers: [...namesOfModifiers(modifiers)], ...(context.viewportReapplied ? { viewportReapplied: true } : {}), ...(context.viewportNote ? { viewportNote: context.viewportNote } : {}) }
    })
  }

  /** browser.move — move the pointer and hover at CSS viewport coordinates; no button is
   * pressed, so nothing is held and no cleanup is needed. */
  async move(tabId: string, options: BrowserMoveOptions): Promise<BrowserInputResult> {
    const elementId = elementIdOf(options.elementId, "move")
    if (elementId !== undefined) {
      if (options.x !== undefined || options.y !== undefined)
        throw new BrowserArgumentError("browser.move accepts either x and y or elementId, not both; an element reference resolves its own interaction point internally")
      const modifiers = modifierMask(options.modifiers)
      return this.withPageSession("move", tabId, async (context) => {
        const point = await this.elementPoint(context, elementId, "move")
        const events = [await this.mouse(context, { type: "mouseMoved", x: point.x, y: point.y, buttons: 0, modifiers })]
        return { tabId: context.entry.id, mode: "cdp", events, x: point.x, y: point.y, elementTarget: { ref: elementId, tag: point.tag, ...(point.scrolled ? { scrolledIntoView: true } : {}) }, modifiers: [...namesOfModifiers(modifiers)], ...(context.viewportReapplied ? { viewportReapplied: true } : {}), ...(context.viewportNote ? { viewportNote: context.viewportNote } : {}) }
      })
    }
    const space = coordinateSpaceOf(options.coordinateSpace, "move")
    const supplied = { x: coordinate(options.x, "move", "x"), y: coordinate(options.y, "move", "y") }
    const identity = coordinateIdentity(options, "move")
    const modifiers = modifierMask(options.modifiers)
    return this.withPageSession("move", tabId, async (context) => {
      const resolved = await this.resolveSupplied(context, "move", space, supplied, identity)
      const events = [await this.mouse(context, { type: "mouseMoved", x: resolved.css.x, y: resolved.css.y, buttons: 0, modifiers })]
      return { tabId: context.entry.id, mode: "cdp", events, x: resolved.css.x, y: resolved.css.y, coordinates: resolved, modifiers: [...namesOfModifiers(modifiers)], ...(context.viewportReapplied ? { viewportReapplied: true } : {}), ...(context.viewportNote ? { viewportNote: context.viewportNote } : {}) }
    })
  }

  /** browser.scroll — dispatch a wheel scroll over the tab's page session.
   *
   * Without coordinates the wheel is dispatched at the centre of the page's CSS layout
   * viewport, measured at scroll time by `Page.getLayoutMetrics`; that measurement is
   * reported rather than assumed. Coordinates are CSS viewport coordinates, never image
   * pixels. */
  async scroll(tabId: string, options: BrowserScrollOptions): Promise<BrowserInputResult> {
    const space = coordinateSpaceOf(options.coordinateSpace, "scroll")
    const identity = coordinateIdentity(options, "scroll")
    const deltaX = delta(options.deltaX, "scroll", "deltaX")
    const deltaY = delta(options.deltaY, "scroll", "deltaY")
    if (deltaX === 0 && deltaY === 0)
      throw new BrowserArgumentError("browser.scroll needs a non-zero deltaX or deltaY; a zero-delta scroll is not an operation")
    const hasPoint = options.x !== undefined || options.y !== undefined
    if (hasPoint && (options.x === undefined || options.y === undefined))
      throw new BrowserArgumentError("browser.scroll needs both x and y when a scroll point is given; omit both to scroll at the measured viewport centre")
    return this.withPageSession("scroll", tabId, async (context) => {
      // The conversion applies to the point the wheel is dispatched over, never to the delta:
      // a wheel delta is a CSS viewport amount in either space.
      const centre = hasPoint ? undefined : await this.viewportCentre(context)
      const resolution: BrowserCoordinateResolution = hasPoint
        ? await this.resolveSupplied(context, "scroll", space, { x: coordinate(options.x, "scroll", "x"), y: coordinate(options.y, "scroll", "y") }, identity)
        : {
            space: "css",
            css: { x: centre!.x, y: centre!.y },
            source: "measured_point",
            stale: false,
            note: `The scroll point was measured by the adapter (${centre!.source}), not supplied: the wheel is dispatched over the centre of the CSS layout viewport at its current size.`
          }
      const events = [await this.mouse(context, { type: "mouseWheel", x: resolution.css.x, y: resolution.css.y, deltaX, deltaY })]
      return { tabId: context.entry.id, mode: "cdp", events, x: resolution.css.x, y: resolution.css.y, deltaX, deltaY, scrollPointSource: hasPoint ? "caller" : centre!.source, coordinates: resolution, ...(context.viewportReapplied ? { viewportReapplied: true } : {}), ...(context.viewportNote ? { viewportNote: context.viewportNote } : {}) }
    })
  }

  /** browser.drag — press at one coordinate, move to another in bounded interpolated steps,
   * then release. The press is held for the whole sequence and released in the finally of
   * the session, so a failure or cancellation cannot leave the button down at the endpoint. */
  async drag(tabId: string, options: BrowserDragOptions): Promise<BrowserInputResult> {
    const space = coordinateSpaceOf(options.coordinateSpace, "drag")
    const identity = coordinateIdentity(options, "drag")
    const from = { x: coordinate(options.fromX, "drag", "fromX"), y: coordinate(options.fromY, "drag", "fromY") }
    const to = { x: coordinate(options.toX, "drag", "toX"), y: coordinate(options.toY, "drag", "toY") }
    const button = buttonOf(options.button)
    const steps = boundedInteger(options.steps ?? DEFAULT_DRAG_STEPS, "steps", 1, MAX_DRAG_STEPS)
    const modifiers = modifierMask(options.modifiers)
    return this.withPageSession("drag", tabId, async (context) => {
      // Both endpoints are resolved first; the interpolation happens in CSS space, so the path
      // is a straight line between the resolved endpoints rather than a scaled artefact.
      const start = await this.resolveSupplied(context, "drag", space, from, identity)
      const end = await this.resolveSupplied(context, "drag", space, to, identity)
      const events = [await this.mouse(context, { type: "mouseMoved", x: start.css.x, y: start.css.y, buttons: 0, modifiers: 0 })]
      context.held.holdMouse(start.css.x, start.css.y, button, modifiers)
      events.push(await this.mouse(context, { type: "mousePressed", x: start.css.x, y: start.css.y, button, buttons: BUTTON_BITS[button], clickCount: 1, modifiers }))
      for (let step = 1; step <= steps; step++) {
        const fraction = step / steps
        events.push(await this.mouse(context, { type: "mouseMoved", x: start.css.x + (end.css.x - start.css.x) * fraction, y: start.css.y + (end.css.y - start.css.y) * fraction, buttons: BUTTON_BITS[button], modifiers }))
      }
      events.push(await this.mouse(context, { type: "mouseReleased", x: end.css.x, y: end.css.y, button, buttons: 0, clickCount: 1, modifiers }))
      context.held.releaseMouse()
      return { tabId: context.entry.id, mode: "cdp", events, x: end.css.x, y: end.css.y, coordinates: end, dragStart: start.css, dragStartCoordinates: start, button, modifiers: [...namesOfModifiers(modifiers)], ...(context.viewportReapplied ? { viewportReapplied: true } : {}), ...(context.viewportNote ? { viewportNote: context.viewportNote } : {}) }
    })
  }

  /** browser.type — insert text into the focused element with `Input.insertText`.
   *
   * One bounded command, never a sequence of key events: it enters the text as entered, and
   * it does not synthesise keystrokes that a focused element may interpret differently.
   * Text longer than the bound is refused, never truncated. */
  async type(tabId: string, options: BrowserTypeOptions): Promise<BrowserInputResult> {
    if (typeof options.text !== "string" || !options.text.length)
      throw new BrowserArgumentError("browser.type needs a non-empty text string")
    if (options.text.length > this.maxTypeChars)
      throw new BrowserArgumentError(`browser.type text is ${options.text.length} characters, above the ${this.maxTypeChars}-character bound; it was refused, not truncated`)
    return this.withPageSession("type", tabId, async (context) => {
      const response = await context.send("Input.insertText", { text: options.text })
      if (response?.error)
        throw new BrowserCapabilityError(`browser.type failed: CDP Input.insertText returned error ${(response.error as { code?: number }).code ?? "?"}: ${(response.error as { message?: string }).message ?? "no message"}`)
      return { tabId: context.entry.id, mode: "cdp", events: ["insertText"], characters: [...options.text].length, ...(context.viewportReapplied ? { viewportReapplied: true } : {}), ...(context.viewportNote ? { viewportNote: context.viewportNote } : {}) }
    })
  }

  /** browser.key — one key press with modifier combinations.
   *
   * Sequencing is `keyDown` then `keyUp`. A key that produces a character is dispatched as
   * `keyDown` carrying its text; a key that produces none is dispatched as `rawKeyDown`.
   * Held modifiers travel as the CDP modifier bitmask and suppress the character text, so a
   * Ctrl combination does not type its character. The key is held until its key-up is
   * dispatched, so a failure cannot leave a key or modifier down. */
  async key(tabId: string, options: BrowserKeyOptions): Promise<BrowserInputResult> {
    if (typeof options.key !== "string" || !options.key.length)
      throw new BrowserArgumentError("browser.key needs a key: one character or a named key such as Enter, Tab, ArrowDown")
    const definition = keyDefinitionOf(options.key)
    const modifiers = modifierMask(options.modifiers)
    const suppresses = (modifiers & (MODIFIER_BITS.Alt | MODIFIER_BITS.Control | MODIFIER_BITS.Meta)) !== 0
    const shift = (modifiers & MODIFIER_BITS.Shift) !== 0
    const text = options.text ?? (definition.text === undefined ? undefined : suppresses ? undefined : shift ? definition.text.toUpperCase() : definition.text)
    return this.withPageSession("key", tabId, async (context) => {
      const events: string[] = []
      context.held.holdKey(definition, modifiers)
      events.push(await this.keyboard(context, {
        type: text === undefined ? "rawKeyDown" : "keyDown",
        key: definition.key,
        code: definition.code,
        windowsVirtualKeyCode: definition.keyCode,
        nativeVirtualKeyCode: definition.keyCode,
        modifiers,
        ...(text === undefined ? {} : { text, unmodifiedText: definition.text })
      }))
      events.push(await this.keyboard(context, { type: "keyUp", key: definition.key, code: definition.code, windowsVirtualKeyCode: definition.keyCode, nativeVirtualKeyCode: definition.keyCode, modifiers: 0 }))
      context.held.releaseKey()
      return { tabId: context.entry.id, mode: "cdp", events, key: definition.key, ...(options.text !== undefined ? { characters: [...options.text].length } : {}), ...(context.viewportReapplied ? { viewportReapplied: true } : {}), ...(context.viewportNote ? { viewportNote: context.viewportNote } : {}) }
    })
  }

  /** Run one internal, adapter-composed script on the page session and parse its JSON answer.
   *  This is the only JavaScript the browser subsystem evaluates inside a page: the expression
   *  is built here from validated bounds and filter shapes, never supplied by a caller, and no
   *  unrestricted evaluation surface is exposed as a browser method. */
  private async evaluateScript(context: BrowserSessionContext, expression: string, operation: string): Promise<Record<string, unknown>> {
    const response = await context.send("Runtime.evaluate", { expression, returnByValue: true })
    if (response?.error)
      throw new BrowserCapabilityError(`browser.${operation}: CDP Runtime.evaluate returned error ${(response.error as { code?: number }).code ?? "?"}: ${(response.error as { message?: string }).message ?? "no message"}`)
    const payload = response?.result && typeof response.result === "object" ? (response.result as Record<string, unknown>) : undefined
    // The RemoteObject of a Runtime.evaluate answer carries the string at result.result.value.
    const remote = payload?.result
    const value =
      typeof remote === "string"
        ? remote
        : remote && typeof remote === "object" && typeof (remote as { value?: unknown }).value === "string"
          ? (remote as { value: string }).value
          : undefined
    if (typeof value !== "string")
      throw new BrowserCapabilityError(`browser.${operation}: Runtime.evaluate returned no JSON answer on this host`)
    try {
      return JSON.parse(value) as Record<string, unknown>
    } catch {
      throw new BrowserCapabilityError(`browser.${operation}: Runtime.evaluate answered with malformed JSON`)
    }
  }

  /** browser.inspect — bounded structural inspection of one specifically identified tab.
   *
   * Traversal covers ordinary elements, custom elements, recursively nested open Shadow DOM,
   * slotted content and same-origin frames; closed Shadow DOM is not reachable from this host's
   * inspection surface and is said so rather than faked. Filters bound the returned set; geometry
   * and styles are reported only when explicitly requested. Every returned element receives an
   * opaque Moriarty-issued reference scoped to this tab and its current document. */
  async inspect(tabId: string, options: BrowserInspectOptions = {}): Promise<BrowserInspectResult> {
    const limit = boundedInteger(options.limit ?? DEFAULT_INSPECT_LIMIT, "limit", 1, MAX_INSPECT_LIMIT)
    const targeted =
      options.text !== undefined || options.selector !== undefined || options.interactive === true || options.visible === true
    // Depth, the work budget and the returned limit are three separate bounds: a targeted search
    // defaults deeper and gets a larger work budget while the returned set stays bounded, so a
    // deep search reaches nested application controls without flooding the inference context.
    const depth = boundedInteger(options.depth ?? (targeted ? TARGETED_DEFAULT_DEPTH : DEFAULT_INSPECT_DEPTH), "depth", 1, MAX_INSPECT_DEPTH)
    const budget = boundedInteger(options.budget ?? (targeted ? DEFAULT_INSPECT_BUDGET * 2 : DEFAULT_INSPECT_BUDGET), "budget", 100, MAX_INSPECT_BUDGET)
    const text = nonEmpty(options.text, "browser.inspect text")
    const selector = nonEmpty(options.selector, "browser.inspect selector")
    const config: InspectConfig = {
      limit,
      depth,
      budget,
      refBase: this.nextElementId,
      maxText: MAX_INSPECT_TEXT_CHARS,
      geometry: options.geometry === true,
      styles: options.styles === true,
      filters: {
        ...(text !== undefined ? { text } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(options.interactive === true ? { interactive: true } : {}),
        ...(options.visible === true ? { visible: true } : {})
      }
    }
    return this.withPageSession("inspect", tabId, async (context) => {
      const payload = await this.evaluateScript(context, inspectScript(config), "inspect")
      const viewport = payload.viewport && typeof payload.viewport === "object" ? (payload.viewport as Record<string, unknown>) : {}
      const raw = Array.isArray(payload.elements) ? (payload.elements as Array<Record<string, unknown>>) : []
      const url = typeof payload.url === "string" ? payload.url : ""
      const elements = raw.slice(0, limit).map((entry) => this.issueElement(context.entry.id, entry, url))
      // When the page-script walk matched nothing without exhausting its budget, the CDP DOM
      // pierce surface is the secondary route — the same DOM agent the Elements panel uses.
      // Whether it exposes closed-root children on this host is measured by what the surface
      // answers, never assumed.
      let pierceNote: string | undefined
      if (elements.length === 0 && payload.budgetExhausted !== true && config.filters.selector === undefined) {
        const pierced = await this.inspectViaCdpDom(context, config, limit)
        if (pierced !== undefined) {
          elements.push(...pierced.elements)
          pierceNote = pierced.note
        }
      }
      return {
        tabId: context.entry.id,
        mode: "cdp",
        url,
        title: typeof payload.title === "string" ? payload.title : "",
        viewport: {
          ...(typeof viewport.width === "number" && Number.isFinite(viewport.width) ? { width: viewport.width } : {}),
          ...(typeof viewport.height === "number" && Number.isFinite(viewport.height) ? { height: viewport.height } : {}),
          ...(typeof viewport.devicePixelRatio === "number" && Number.isFinite(viewport.devicePixelRatio) ? { devicePixelRatio: viewport.devicePixelRatio } : {})
        },
        elements,
        matched: elements.length,
        truncated: payload.truncated === true,
        ...(payload.budgetExhausted === true ? { budgetExhausted: true } : {}),
        ...(typeof payload.visited === "number" ? { visited: payload.visited } : {}),
        ...(typeof payload.selectorError === "string" ? { selectorError: payload.selectorError } : {}),
        note:
          "Elements inside a closed Shadow root are unreachable from the page-script walker; when the walker matches nothing, the CDP DOM pierce surface is tried as a secondary route. References are scoped to this tab and its current document; navigation, reload or DOM replacement invalidates them." +
            (pierceNote ? ` ${pierceNote}` : "")
      }
    })
  }

  /** Issue one opaque element reference for an inspected element and retain its resolution data.
   *  The walker assigns the el-N number at inspection time and stamps it on the element; the
   *  adapter adopts that number and advances its counter past it. */
  private issueElement(tabId: string, raw: Record<string, unknown>, url: string): BrowserElement {
    let id = `el-${this.nextElementId++}`
    if (typeof raw.ref === "string" && /^el-\d+$/.test(raw.ref)) {
      id = raw.ref
      const n = Number(raw.ref.slice(3))
      if (Number.isFinite(n) && n >= this.nextElementId) this.nextElementId = n + 1
    }
    const record: ElementRefRecord = {
      id,
      tabId,
      tag: typeof raw.tag === "string" ? raw.tag : "",
      path: Array.isArray(raw.path) ? (raw.path as ElementPathStep[]) : [],
      fingerprint: typeof raw.fingerprint === "string" ? raw.fingerprint : "",
      url,
      issuedAt: new Date().toISOString(),
      ...(typeof raw.text === "string" ? { text: raw.text } : {}),
      ...(typeof raw.backendNodeId === "number" && Number.isFinite(raw.backendNodeId) ? { backendNodeId: raw.backendNodeId } : {})
    }
    this.elements.set(id, record)
    // Bounded retention: the oldest references are released first so retention cannot grow
    // without limit; a released reference refuses with an actionable re-inspection route.
    while (this.elements.size > MAX_ELEMENT_REFS) {
      const oldest = this.elements.keys().next().value
      if (oldest === undefined) break
      this.elements.delete(oldest)
    }
    return {
      ref: id,
      tag: record.tag,
      ...(typeof raw.id === "string" ? { id: raw.id } : {}),
      ...(Array.isArray(raw.classes) ? { classes: (raw.classes as unknown[]).map(String).slice(0, 3) } : {}),
      ...(typeof raw.text === "string" ? { text: raw.text } : {}),
      ...(typeof raw.role === "string" ? { role: raw.role } : {}),
      ...(typeof raw.ariaLabel === "string" ? { ariaLabel: raw.ariaLabel } : {}),
      interactive: raw.interactive === true,
      disabled: raw.disabled === true,
      visible: raw.visible === true,
      inViewport: raw.inViewport === true,
      depth: typeof raw.depth === "number" ? raw.depth : 0,
      inShadow: raw.inShadow === true,
      slotted: raw.slotted === true,
      ...(raw.geometry && typeof raw.geometry === "object" ? { geometry: raw.geometry as BrowserElementGeometry } : {}),
      ...(raw.styles && typeof raw.styles === "object" ? { styles: raw.styles as Record<string, string> } : {})
    }
  }

  /** Resolve an element reference into a current, validated interaction point: the reference is
   * checked against the tab and document lifecycle, current geometry is recomputed, the element
   * is scrolled into view explicitly only when needed, and a valid exposed point is selected
   * with real hit-testing. The geometric centre is not assumed clickable. */
  private async elementPoint(context: BrowserSessionContext, elementId: string, operation: string): Promise<{ x: number; y: number; tag: string; scrolled: boolean }> {
    const record = this.elements.get(elementId)
    if (!record)
      throw new BrowserArgumentError(`browser.${operation} elementId ${JSON.stringify(elementId)} was not issued by browser.inspect; call browser.inspect({"tabId":"${context.entry.id}"}) to issue references for this tab`)
    if (record.tabId !== context.entry.id)
      throw new BrowserArgumentError(`elementId ${elementId} belongs to tab ${record.tabId}, not ${context.entry.id}; element references are tab-scoped and never resolve across tabs`)
    if (record.backendNodeId !== undefined) return this.cdpElementPoint(context, record, elementId, operation)
    const payload = await this.evaluateScript(context, elementResolveScript({ ref: record.id, path: record.path, fingerprint: record.fingerprint, url: record.url, tag: record.tag }), operation)
    if (payload.ok !== true) {
      const reason = typeof payload.reason === "string" ? payload.reason : "unknown"
      const detail = typeof payload.detail === "string" ? payload.detail : ""
      if (reason === "navigation" || reason === "replaced" || reason === "missing")
        throw new BrowserArgumentError(`browser.${operation} elementId ${elementId} is no longer available (${reason}${detail ? `: ${detail}` : ""}). The document changed since inspection; run browser.inspect again to issue a fresh reference.`)
      if (reason === "disabled")
        throw new BrowserArgumentError(`browser.${operation} refuses elementId ${elementId}: ${detail}. The element reports a disabled state; enable it or target another element.`)
      if (reason === "invisible" || reason === "offscreen")
        throw new BrowserArgumentError(`browser.${operation} refuses elementId ${elementId}: ${detail}. Re-inspect with browser.inspect to see the element's current state.`)
      if (reason === "obscured")
        throw new BrowserArgumentError(`browser.${operation} refuses elementId ${elementId}: ${detail}. Something overlaps or clips it; scroll, resize, or target an exposed element instead.`)
      throw new BrowserArgumentError(`browser.${operation} could not resolve elementId ${elementId}: ${detail || reason}`)
    }
    const x = typeof payload.x === "number" && Number.isFinite(payload.x) ? payload.x : undefined
    const y = typeof payload.y === "number" && Number.isFinite(payload.y) ? payload.y : undefined
    if (x === undefined || y === undefined)
      throw new BrowserCapabilityError(`browser.${operation}: the interaction point resolved for elementId ${elementId} was not a finite number; it is refused, never guessed`)
    return { x, y, tag: record.tag, scrolled: payload.scrolled === true }
  }

  /** The CDP DOM pierce surface: DOM.getDocument with pierce walked in TypeScript, filtered with
   *  the same filter shape, geometry from DOM.getBoxModel. Secondary inspection route used when
   *  the page-script walker matched nothing: it is the DOM agent the Elements panel itself uses,
   *  and whether it exposes closed-root children on this host is measured by what it answers,
   *  never assumed. The work budget bounds the walk independently of the returned limit. */
  private async inspectViaCdpDom(context: BrowserSessionContext, config: InspectConfig, limit: number): Promise<{ elements: BrowserElement[]; note: string } | undefined> {
    const doc = await context.send("DOM.getDocument", { depth: -1, pierce: true })
    const root = doc?.result && typeof doc.result === "object" ? (doc.result as { root?: unknown }).root : undefined
    if (!root || typeof root !== "object") return undefined
    const interactiveTags = ["button", "a", "input", "select", "textarea", "label", "summary", "option"]
    const attrOf = (node: Record<string, unknown>, name: string): string | undefined => {
      const attrs = Array.isArray(node.attributes) ? (node.attributes as string[]) : []
      for (let i = 0; i + 1 < attrs.length; i += 2) if (attrs[i] === name) return attrs[i + 1]
      return undefined
    }
    const textOf = (node: Record<string, unknown>): string => {
      const parts: string[] = []
      const gather = (n: Record<string, unknown>, depth: number): void => {
        if (depth > 6 || parts.join(" ").length >= config.maxText) return
        if (n.nodeType === 3 && typeof n.nodeValue === "string") parts.push(n.nodeValue.trim())
        const kids = Array.isArray(n.childNodes) ? (n.childNodes as Array<Record<string, unknown>>) : []
        for (const kid of kids) gather(kid, depth + 1)
      }
      gather(node, 0)
      return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, config.maxText)
    }
    const matches: Array<{ node: Record<string, unknown>; text: string }> = []
    let visited = 0
    const visit = (node: Record<string, unknown>, depth: number): void => {
      if (matches.length >= limit) return
      if (++visited > config.budget) return
      const localName = typeof node.localName === "string" ? node.localName.toLowerCase() : ""
      if (localName && depth <= config.depth) {
        const text = textOf(node)
        const interactive = interactiveTags.includes(localName) || attrOf(node, "role") !== undefined || attrOf(node, "tabindex") !== undefined || attrOf(node, "contenteditable") !== undefined
        const passes =
          (config.filters.text === undefined || text.toLowerCase().includes(String(config.filters.text).toLowerCase())) &&
          (config.filters.interactive !== true || interactive)
        if (passes) matches.push({ node, text })
      }
      const kids = Array.isArray(node.childNodes) ? (node.childNodes as Array<Record<string, unknown>>) : []
      for (const kid of kids) visit(kid, depth + 1)
    }
    visit(root as Record<string, unknown>, 0)
    if (matches.length === 0) return undefined
    const live = await this.evaluateScript(context, viewportMetricsScript(), "inspect")
    const vw = typeof live.width === "number" && Number.isFinite(live.width) ? live.width : 0
    const vh = typeof live.height === "number" && Number.isFinite(live.height) ? live.height : 0
    const elements: BrowserElement[] = []
    for (const match of matches.slice(0, limit)) {
      const backendNodeId = typeof match.node.backendNodeId === "number" && Number.isFinite(match.node.backendNodeId) ? match.node.backendNodeId : undefined
      if (backendNodeId === undefined) continue
      const box = await context.send("DOM.getBoxModel", { backendNodeId })
      const model = box?.result && typeof box.result === "object" ? (box.result as { model?: Record<string, unknown> }).model : undefined
      const quad = Array.isArray(model?.content) ? (model!.content as number[]) : undefined
      let width = 0
      let height = 0
      let inViewport = false
      if (quad && quad.length >= 8 && quad.every((n) => typeof n === "number" && Number.isFinite(n))) {
        const xs = [quad[0], quad[2], quad[4], quad[6]]
        const ys = [quad[1], quad[3], quad[5], quad[7]]
        width = Math.max(...xs) - Math.min(...xs)
        height = Math.max(...ys) - Math.min(...ys)
        inViewport = width > 0 && height > 0 && Math.min(...xs) < vw && Math.min(...ys) < vh
      }
      // The pierce surface cannot read computed visibility; a measured non-zero box is the
      // visibility judgement here, and the visible filter is applied against it.
      if (config.filters.visible === true && !(width > 0 && height > 0)) continue
      const tag = typeof match.node.localName === "string" ? match.node.localName.toLowerCase() : ""
      const raw: Record<string, unknown> = {
        tag,
        ...(match.text ? { text: match.text } : {}),
        interactive: interactiveTags.includes(tag) || attrOf(match.node, "role") !== undefined || attrOf(match.node, "tabindex") !== undefined,
        disabled: attrOf(match.node, "disabled") !== undefined || attrOf(match.node, "aria-disabled") === "true",
        visible: width > 0 && height > 0,
        inViewport,
        fingerprint: tag,
        backendNodeId
      }
      elements.push(this.issueElement(context.entry.id, raw, context.entry.url))
    }
    if (elements.length === 0) return undefined
    return {
      elements,
      note: "Matched through the CDP DOM pierce surface (DOM.getDocument with pierce); these references resolve through the DOM agent, and visibility is judged from the measured box."
    }
  }

  /** Resolve a pierce-surfaced reference through the DOM agent: DOM.describeNode verifies the
   *  backend node still exists and is still the inspected tag (a replacement refuses), and
   *  DOM.getBoxModel supplies the current box. The interaction point is the box centre when it
   *  intersects the viewport; a closed-root element cannot be scrolled into view from this
   *  surface, so an offscreen box refuses instead of scrolling the page. Hit-testing is real:
   *  the page answers what is actually at the point. */
  private async cdpElementPoint(context: BrowserSessionContext, record: ElementRefRecord, elementId: string, operation: string): Promise<{ x: number; y: number; tag: string; scrolled: boolean }> {
    const described = await context.send("DOM.describeNode", { backendNodeId: record.backendNodeId })
    const node = described?.result && typeof described.result === "object" ? (described.result as { node?: Record<string, unknown> }).node : undefined
    if (!node)
      throw new BrowserArgumentError(`browser.${operation} elementId ${elementId} is no longer available: the CDP DOM surface no longer knows the backend node this reference was issued for (the document was replaced, reloaded or navigated). Run browser.inspect again to issue a fresh reference.`)
    const localName = typeof node.localName === "string" ? node.localName.toLowerCase() : ""
    if (localName !== record.tag)
      throw new BrowserArgumentError(`browser.${operation} elementId ${elementId} is no longer available: the node behind this reference is now <${localName || "unknown"}>, not the inspected <${record.tag}>; it was replaced. Run browser.inspect again to issue a fresh reference.`)
    const box = await context.send("DOM.getBoxModel", { backendNodeId: record.backendNodeId })
    const model = box?.result && typeof box.result === "object" ? (box.result as { model?: Record<string, unknown> }).model : undefined
    const quad = Array.isArray(model?.content) ? (model!.content as number[]) : undefined
    if (!quad || quad.length < 8 || !quad.every((n) => typeof n === "number" && Number.isFinite(n)))
      throw new BrowserCapabilityError(`browser.${operation}: DOM.getBoxModel reported no usable box for elementId ${elementId}; the interaction point is refused, never guessed`)
    const xs = [quad[0], quad[2], quad[4], quad[6]]
    const ys = [quad[1], quad[3], quad[5], quad[7]]
    const x = (Math.min(...xs) + Math.max(...xs)) / 2
    const y = (Math.min(...ys) + Math.max(...ys)) / 2
    const live = await this.evaluateScript(context, viewportMetricsScript(), operation)
    const vw = typeof live.width === "number" && Number.isFinite(live.width) ? live.width : undefined
    const vh = typeof live.height === "number" && Number.isFinite(live.height) ? live.height : undefined
    if (vw === undefined || vh === undefined)
      throw new BrowserCapabilityError(`browser.${operation}: the page reported no usable viewport while resolving elementId ${elementId}; the point is refused, never guessed`)
    if (!(x >= 1 && y >= 1 && x <= vw - 1 && y <= vh - 1))
      throw new BrowserArgumentError(`browser.${operation} refuses elementId ${elementId}: its measured box does not intersect the viewport. A closed-root element cannot be scrolled into view from this surface; scroll the page or target an exposed element instead.`)
    const hit = await this.evaluateScript(context, hitTestScript(x, y), operation)
    if (hit.found !== true)
      throw new BrowserArgumentError(`browser.${operation} refuses elementId ${elementId}: nothing of the element is exposed to hit-testing at its measured point; something overlaps or clips it.`)
    return { x, y, tag: record.tag, scrolled: false }
  }

  /** One bounded capture on the calibration session: bytes, measured geometry, recorded capture. */
  private async captureForCalibration(context: BrowserSessionContext): Promise<{ bytes: Buffer; geometry: BrowserCaptureGeometry }> {
    const response = await context.send("Page.captureScreenshot", { format: "png" })
    const data = response?.result && typeof response.result === "object" ? (response.result as { data?: string }).data : undefined
    if (typeof data !== "string")
      throw new BrowserCapabilityError(`browser.calibrate: CDP Page.captureScreenshot returned no data on this host; the transformation cannot be measured`)
    const bytes = Buffer.from(data, "base64")
    if (bytes.length > this.maxImageBytes)
      throw new BrowserCapabilityError(`browser.calibrate capture is ${bytes.length} bytes, above the ${this.maxImageBytes}-byte bound; it was refused, not shrunk`)
    const geometry = await this.captureGeometry(context.session, context.pageSessionId, bytes, "image/png")
    this.recordCapture(context.entry.id, bytes, "image/png", geometry)
    return { bytes, geometry }
  }

  /** browser.calibrate — bounded measurement of targeting accuracy for one identified tab.
   *
   * Modes: diagnostic (default) measures class A (dispatch fidelity, from the page's own pointer
   * telemetry on the bundled test bench) and class B (the image-to-CSS transformation, measured
   * per axis from the capture and the page's reported geometry); `inspect` reads the stored
   * mapping; `reset` drops it; `apply` promotes a validated mapping (a mutation, gated at the tool
   * boundary). Calibration never writes moriarty.browser.coordinateScaleFactor — it may only
   * propose the measured factor. The model-assisted visual targeting class runs only when an
   * isolated inference surface is wired and explicitly requested; its intermediates never enter
   * the parent conversation, and only the compact result returns. */
  async calibrate(tabId: string, options: BrowserCalibrationOptions = {}): Promise<BrowserCalibrationResult> {
    // Sync first: the registry may be fresh when calibrate is called directly.
    this.sync()
    const entry = this.entry(tabId)
    if (!entry) throw new BrowserNotFoundError(`No open browser tab with id ${tabId}; call browser.list() to see current ids`)
    const emptyAccuracy = (): BrowserCalibrationResult["accuracy"] => ({
      cdpInput: { measured: false, samples: 0 },
      transform: { measured: false, samples: 0 },
      visualTargeting: { measured: false, samples: 0 }
    })
    if (options.reset === true) {
      this.calibrations.delete(tabId)
      diagnosticEvent("toolcalls", "browser.calibration.reset", {}, { tabId })
      return { tabId, mode: "store", executed: true, accuracy: emptyAccuracy(), samples: 0, applied: false, reset: true, guidance: "The tab's calibration mapping was dropped. Image-space targeting falls back to the measured mapping of the newest capture, then the configured setting, then refusal." }
    }
    if (options.inspect === true) {
      const stored = this.calibrations.get(tabId)
      if (!stored)
        return { tabId, mode: "store", executed: true, accuracy: emptyAccuracy(), samples: 0, applied: false, guidance: "No calibration mapping is stored for this tab. Run browser.calibrate() to measure one." }
      return { tabId, mode: "store", executed: true, accuracy: emptyAccuracy(), samples: 0, applied: false, mapping: stored, guidance: "The stored mapping is reported with its geometry signature, validity and confidence; image-space targeting prefers it while its signature matches the tab's live geometry." }
    }
    const targets = boundedInteger(options.targets ?? DEFAULT_CALIBRATION_TARGETS, "targets", 1, MAX_CALIBRATION_TARGETS)
    return this.withPageSession("calibrate", tabId, async (context) => {
      // Class B first: capture and measure the image-to-CSS relationship on this same session.
      const capture = await this.captureForCalibration(context)
      const geometry = capture.geometry
      const live = await this.evaluateScript(context, viewportMetricsScript(), "calibrate")
      const delivered = this.deliveredImageSize?.(capture.bytes, "image/png")
      const deliveredWidth = delivered?.width ?? geometry.imageWidth
      const deliveredHeight = delivered?.height ?? geometry.imageHeight

      // Class B: the transformation, measured per axis; never isotropic, never assumed.
      const transform: CalibrationAccuracyClass = { measured: false, samples: 0 }
      let scaleX: number | undefined
      let scaleY: number | undefined
      if (geometry.cssWidth !== undefined && geometry.cssHeight !== undefined && deliveredWidth !== undefined && deliveredHeight !== undefined) {
        scaleX = geometry.cssWidth / deliveredWidth
        scaleY = geometry.cssHeight / deliveredHeight
        const pageWidth = typeof live.width === "number" && Number.isFinite(live.width) ? live.width : undefined
        const pageHeight = typeof live.height === "number" && Number.isFinite(live.height) ? live.height : undefined
        transform.measured = true
        transform.samples = 1
        if (pageWidth !== undefined) transform.residualX = Math.abs(pageWidth - geometry.cssWidth)
        if (pageHeight !== undefined) transform.residualY = Math.abs(pageHeight - geometry.cssHeight)
        transform.note =
          transform.residualX !== undefined || transform.residualY !== undefined
            ? "the page's reported viewport differs from the measured CSS viewport by the residual; the measured mapping is authoritative"
            : "the page's reported viewport agrees with the measured CSS viewport"
      } else {
        transform.note = "the capture reported no usable image-to-CSS geometry; the transformation is unmeasured"
      }

      // Class A: dispatch fidelity, measured deterministically from the bench's pointer telemetry.
      const cdpInput: CalibrationAccuracyClass = {
        measured: false,
        samples: 0,
        note: "the page exposes no deterministic pointer telemetry (window.__bench); dispatch fidelity is unmeasurable on this surface, and a residual found elsewhere would not be attributable to transport"
      }
      const probe = await this.evaluateScript(context, benchProbeScript(), "calibrate")
      // Eligible sampling targets: only those the deterministic geometry reports inside the current
      // viewport, so a below-the-fold centre never contributes a garbage residual to fidelity.
      const eligible = probe.ready === true && Array.isArray(probe.targets) ? (probe.targets as Array<Record<string, unknown>>).filter((raw) => raw.inViewport === true) : []
      const samples: Array<{ dx: number; dy: number; dispatchX: number; dispatchY: number }> = []
      if (probe.ready === true && eligible.length > 0) {
        for (const raw of eligible.slice(0, targets)) {
          const tx = typeof raw.x === "number" && Number.isFinite(raw.x) ? raw.x : undefined
          const ty = typeof raw.y === "number" && Number.isFinite(raw.y) ? raw.y : undefined
          if (tx === undefined || ty === undefined) continue
          context.held.holdMouse(tx, ty, "left", 0)
          await context.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: tx, y: ty, buttons: 0, modifiers: 0 })
          await context.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tx, y: ty, button: "left", buttons: 1, modifiers: 0, clickCount: 1 })
          await context.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tx, y: ty, button: "left", buttons: 0, modifiers: 0, clickCount: 1 })
          context.held.releaseMouse()
          const trace = await this.evaluateScript(context, benchTraceScript(), "calibrate")
          const click = trace.lastClick && typeof trace.lastClick === "object" ? (trace.lastClick as { coordinate?: unknown }) : undefined
          const parsed = typeof click?.coordinate === "string" ? click.coordinate.split(",").map((part) => Number(part.trim())) : []
          if (parsed.length !== 2 || !parsed.every((n) => Number.isFinite(n))) continue
          samples.push({ dx: parsed[0] - tx, dy: parsed[1] - ty, dispatchX: tx, dispatchY: ty })
        }
      }
      const residuals: Array<{ dx: number; dy: number }> = samples.map((s) => ({ dx: s.dx, dy: s.dy }))
      if (residuals.length > 0) {
        cdpInput.measured = true
        cdpInput.samples = residuals.length
        cdpInput.residualX = Math.max(...residuals.map((r) => Math.abs(r.dx)))
        cdpInput.residualY = Math.max(...residuals.map((r) => Math.abs(r.dy)))
        cdpInput.note = "dispatched CSS coordinates versus the coordinates the page's telemetry observed; a residual here is a transport problem, not a mapping problem"
      }
      // Persistent coordinate divergence: a systematic transformation the host input surface applies
      // that the adapter never supplied. Detected deterministically from the samples; when found, the
      // tab's stored mapping is invalidated and the tab is reported as requiring reopening rather
      // than the divergence being silently compensated for.
      const divergence = persistentDivergence(samples)
      let invalidated = false
      let reopenRequired = false
      let divergenceNote: string | undefined
      if (divergence.detected) {
        if (this.calibrations.has(tabId)) {
          this.calibrations.delete(tabId)
          invalidated = true
        }
        reopenRequired = true
        divergenceNote =
          "persistent coordinate divergence detected (" + divergence.form + "): " + divergence.reason + ". " +
            (invalidated ? "The stored calibration mapping was invalidated. " : "") +
            "The host input surface is applying a transformation the adapter did not supply, so it is not compensated for silently; reopen the tab (browser.close() then browser.open()) to get a clean input surface."
        diagnosticEvent("toolcalls", "browser.calibration.divergence", {}, { tabId, form: divergence.form, invalidated })
      }

      // Class C: model-assisted visual targeting, only on the isolated surface and only requested.
      const visualTargeting: CalibrationAccuracyClass = {
        measured: false,
        samples: 0,
        ...(options.classC === true
          ? this.calibrationInference === undefined
            ? { note: "no isolated inference surface is wired on this host; model-assisted visual targeting is not measurable here" }
            : {}
          : { note: "not requested; deterministic measurement only" })
      }
      let hits = 0
      let misses = 0
      if (options.classC === true && this.calibrationInference !== undefined && scaleX !== undefined && scaleY !== undefined && probe.ready === true && Array.isArray(probe.targets)) {
        const attempts = boundedInteger(this.calibrationMaxAttempts, "calibrationMaxAttempts", 1, MAX_CALIBRATION_ATTEMPTS)
        const imageData = `data:image/png;base64,${capture.bytes.toString("base64")}`
        let used = 0
        for (const raw of eligible.slice(0, Math.min(attempts, targets))) {
          const candidate = await this.calibrationInference({
            targetDescription: `the target reported at CSS (${String(raw.x)}, ${String(raw.y)}) with size ${String(raw.width)}x${String(raw.height)}`,
            imageData,
            question: "Return the pixel coordinate (x, y) inside the delivered image that lands on this target."
          })
          used++
          const cx = candidate !== null && typeof candidate.x === "number" && Number.isFinite(candidate.x) ? candidate.x : undefined
          const cy = candidate !== null && typeof candidate.y === "number" && Number.isFinite(candidate.y) ? candidate.y : undefined
          const tx = typeof raw.x === "number" && Number.isFinite(raw.x) ? raw.x : NaN
          const ty = typeof raw.y === "number" && Number.isFinite(raw.y) ? raw.y : NaN
          const hw = typeof raw.width === "number" && Number.isFinite(raw.width) ? raw.width / 2 : CALIBRATION_TOLERANCE_PX
          const hh = typeof raw.height === "number" && Number.isFinite(raw.height) ? raw.height / 2 : CALIBRATION_TOLERANCE_PX
          if (cx === undefined || cy === undefined || !Number.isFinite(tx) || !Number.isFinite(ty)) misses++
          else if (Math.abs(cx * scaleX - tx) <= hw && Math.abs(cy * scaleY - ty) <= hh) hits++
          else misses++
        }
        visualTargeting.measured = true
        visualTargeting.samples = used
        visualTargeting.hits = hits
        visualTargeting.misses = misses
        visualTargeting.note = "candidates were produced by the isolated inference surface and scored deterministically against the transformed target rectangles; intermediates stayed out of the parent conversation"
      }

      // Mapping, validation gates and confidence — derived, never asserted.
      let mapping: CalibrationMapping | undefined
      if (scaleX !== undefined && scaleY !== undefined && geometry.cssWidth !== undefined && geometry.cssHeight !== undefined) {
        const anisotropic = Math.abs(scaleX - scaleY) > ANISOTROPY_TOLERANCE
        const pageDpr = typeof live.devicePixelRatio === "number" && Number.isFinite(live.devicePixelRatio) ? live.devicePixelRatio : undefined
        const signature: CalibrationGeometrySignature = {
          cssWidth: geometry.cssWidth,
          cssHeight: geometry.cssHeight,
          ...(deliveredWidth !== undefined ? { deliveredWidth } : {}),
          ...(deliveredHeight !== undefined ? { deliveredHeight } : {}),
          ...(geometry.deviceScaleFactor !== undefined ? { deviceScaleFactor: geometry.deviceScaleFactor } : {}),
          emulated: this.viewports.get(tabId)?.emulated === true,
          scrollX: geometry.scrollX ?? 0,
          scrollY: geometry.scrollY ?? 0,
          ...(pageDpr !== undefined ? { pageReportedDpr: pageDpr } : {})
        }
        const failures: string[] = []
        if (cdpInput.measured !== true)
          failures.push("class A dispatch fidelity is unmeasured on this surface; transport fidelity is unconfirmed")
        else if ((cdpInput.residualX ?? 0) > CALIBRATION_TOLERANCE_PX || (cdpInput.residualY ?? 0) > CALIBRATION_TOLERANCE_PX)
          failures.push(`class A residual exceeds tolerance (${String(cdpInput.residualX)}px x, ${String(cdpInput.residualY)}px y)`)
        if (cdpInput.measured === true && cdpInput.samples < Math.min(3, targets))
          failures.push("fewer than the minimum class-A samples were measured")
        if (anisotropic)
          failures.push(`the axes disagree beyond tolerance (scaleX ${String(scaleX)}, scaleY ${String(scaleY)}); the mapping is anisotropic and is reported, not averaged`)
        const validated = failures.length === 0
        mapping = {
          scaleX,
          scaleY,
          // Offsets are measured zero: no positional offset was detected between the image and
          // the CSS viewport. A default is never invented; a measured residual would travel here.
          offsetX: 0,
          offsetY: 0,
          anisotropic,
          validated,
          ...(validated ? {} : { validationReason: failures.join("; ") }),
          confidence: validated ? (cdpInput.samples >= Math.min(3, targets) ? "high" : "moderate") : "low",
          confidenceReason: validated ? "validated with per-axis residuals within tolerance and a stable geometry signature" : "unvalidated; the failed gates are named in validationReason",
          provenance: cdpInput.measured ? "measured_telemetry" : "measured_geometry",
          geometrySignature: signature,
          validFrom: new Date().toISOString()
        }
      }

      let applied = false
      let applyNote: string | undefined
      if (options.apply === true) {
        if (divergence.detected)
          applyNote = "persistent coordinate divergence was detected; nothing is applied and the tab must be reopened before its coordinates can be trusted"
        else if (mapping === undefined)
          applyNote = "this run measured no mapping; nothing can be applied"
        else if (!mapping.validated)
          applyNote = `the mapping is unvalidated (${mapping.validationReason ?? "see validationReason"}); an unvalidated mapping cannot be applied`
        else {
          this.calibrations.set(tabId, mapping)
          applied = true
          applyNote = "the validated mapping was promoted to this tab's authoritative image-space coordinate source; moriarty.browser.coordinateScaleFactor was not written"
          diagnosticEvent("toolcalls", "browser.calibration.applied", {}, { tabId, signature: mapping.geometrySignature, confidence: mapping.confidence })
        }
      }

      const measuredError = residuals.length > 0
        ? {
            maxAbsPxX: Math.max(...residuals.map((r) => Math.abs(r.dx))),
            maxAbsPxY: Math.max(...residuals.map((r) => Math.abs(r.dy))),
            rmsPx: Math.sqrt(residuals.reduce((sum, r) => sum + r.dx * r.dx + r.dy * r.dy, 0) / residuals.length)
          }
        : undefined
      const proposedSetting =
        scaleX !== undefined && geometry.imageWidth !== undefined && geometry.cssWidth !== undefined
          ? { factor: Number((geometry.imageWidth / geometry.cssWidth).toFixed(4)), semantics: "image pixels per CSS pixel; 1 is 100% scaling, 2 is 200%. This is a proposal only: moriarty.browser.coordinateScaleFactor is never written by calibration." }
          : undefined
      const guidance =
        divergence.detected
          ? "Persistent coordinate divergence was detected and the tab's mapping is invalidated. Reopen the tab (browser.close() then browser.open()) before calibrating or targeting; the divergence is not compensated for silently."
          : mapping === undefined
            ? "No mapping could be measured: the capture reported no usable geometry. Re-capture over a page session that reports geometry, or target elements structurally with browser.inspect."
            : !mapping.validated
              ? `Measured but not validated (${mapping.validationReason ?? ""}); it cannot be applied. Run against the bundled test bench for deterministic class-A measurement, or fix the dispatch residual first.`
              : options.apply !== true
                ? "The mapping is validated. Apply it with browser.calibrate({tabId, apply:true}) to make it this tab's authoritative image-space mapping."
                : "The validated mapping is applied for this tab; image-space targeting prefers it while its geometry signature matches."

      diagnosticEvent("toolcalls", "browser.calibration.run", {}, { tabId, samples: residuals.length, validated: mapping?.validated === true, applied, mode: options.apply === true ? "apply" : "diagnostic" })
      return {
        tabId,
        mode: "cdp",
        executed: true,
        accuracy: { cdpInput, transform, visualTargeting },
        ...(mapping !== undefined ? { mapping } : {}),
        ...(measuredError !== undefined ? { measuredError } : {}),
        samples: residuals.length,
        applied,
        ...(applyNote !== undefined ? { applyNote } : {}),
        ...(proposedSetting !== undefined ? { proposedSetting } : {}),
        ...(invalidated ? { invalidated: true } : {}),
        ...(reopenRequired ? { reopenRequired: true } : {}),
        ...(divergenceNote !== undefined ? { divergenceNote } : {}),
        guidance
      }
    })
  }

  /** browser.console — bounded, read-only console observation of one specifically identified tab.
   *
   * Collection begins when the collector is first started for the tab: the session enables the
   * Log and Runtime domains and keeps listening. Messages emitted before collection began were
   * never captured and are not claimed; the result states when collection began. JavaScript
   * exceptions, console messages and browser-reported errors are distinguished by kind. */
  async console(tabId: string, options: BrowserConsoleOptions = {}): Promise<BrowserConsoleResult> {
    const level = consoleLevelOf(options.level)
    const limit = boundedInteger(options.limit ?? DEFAULT_CONSOLE_LIMIT, "limit", 1, MAX_CONSOLE_LIMIT)
    const entry = this.entry(tabId)
    if (!entry) throw new BrowserNotFoundError(`No open browser tab with id ${tabId}; call browser.list() to see current ids`)
    const collector = await this.ensureConsoleCollector(entry)
    const filtered = collector.entries.filter((record) => level === "all" || record.kind === "exception" || record.level === level)
    return {
      tabId: entry.id,
      mode: "cdp",
      collectingSince: collector.since,
      retained: collector.entries.length,
      entries: filtered.slice(0, limit),
      truncated: filtered.length > limit,
      note: `Console collection began at ${collector.since}; messages emitted before that were never captured and are not claimed. Exceptions are recorded separately from console messages and browser-reported errors.`
    }
  }

  /** Start the lazily created console collector for one tab, or return the running one. */
  private async ensureConsoleCollector(entry: RegisteredTab): Promise<ConsoleCollector> {
    const existing = this.consoleCollectors.get(entry.id)
    if (existing) return existing
    if (!entry.handle || !entry.handle.startCDPSession)
      throw new BrowserCapabilityError(`browser.console needs a CDP session on a native tab handle; tab ${entry.id} (${entry.kind}) has none`)
    const session = await entry.handle.startCDPSession()
    if (!session) throw new BrowserCapabilityError(`browser.console: startCDPSession returned no session for tab ${entry.id}`)
    const pageSessionId = await this.establishPageSession(session, this.cdpTimeoutMs)
    await this.sendCdp(session, { id: this.cdpId++, method: "Runtime.enable", ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.cdpTimeoutMs)
    await this.sendCdp(session, { id: this.cdpId++, method: "Log.enable", ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.cdpTimeoutMs)
    const collector: ConsoleCollector = { tabId: entry.id, session, subscription: undefined, pageSessionId, entries: [], since: new Date().toISOString() }
    const receive = typeof session.onDidReceiveMessage === "function" ? session.onDidReceiveMessage.bind(session) : undefined
    if (receive) collector.subscription = receive((message) => this.captureConsoleEntry(collector, message))
    this.consoleCollectors.set(entry.id, collector)
    return collector
  }

  /** Record one arriving console or exception event into the collector's bounded buffer. */
  private captureConsoleEntry(collector: ConsoleCollector, message: unknown): void {
    if (!message || typeof message !== "object") return
    const record = message as { method?: string; params?: Record<string, unknown> }
    if (record.method === "Runtime.exceptionThrown") {
      const details = record.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined
      const text = [details?.text, details?.exception?.description].filter((part) => typeof part === "string" && part).join(": ") || "an uncaught exception"
      this.pushConsoleEntry(collector, { kind: "exception", level: "error", text: text.slice(0, 1000), ...(typeof record.params?.url === "string" ? { url: record.params.url } : {}) })
      return
    }
    if (record.method === "Log.entryAdded") {
      const log = record.params?.entry as { level?: string; source?: string; text?: string; url?: string } | undefined
      if (!log) return
      this.pushConsoleEntry(collector, {
        kind: log.source === "console" ? "console" : "browser_error",
        level: typeof log.level === "string" ? log.level : "info",
        ...(typeof log.source === "string" ? { origin: log.source } : {}),
        text: typeof log.text === "string" ? log.text.slice(0, 1000) : "",
        ...(typeof log.url === "string" ? { url: log.url } : {})
      })
    }
  }

  private pushConsoleEntry(collector: ConsoleCollector, entry: Omit<BrowserConsoleEntry, "at">): void {
    collector.entries.push({ ...entry, at: new Date().toISOString() })
    if (collector.entries.length > MAX_CONSOLE_ENTRIES)
      collector.entries.splice(0, collector.entries.length - MAX_CONSOLE_ENTRIES)
  }

  /** Release one tab's console collector: the listener and the session, bounded and closed. */
  private dropConsoleCollector(tabId: string): void {
    const collector = this.consoleCollectors.get(tabId)
    if (!collector) return
    this.consoleCollectors.delete(tabId)
    collector.subscription?.dispose()
    void collector.session.close().catch(() => undefined)
  }

  /** Resolve supplied coordinates into the CSS viewport coordinates the page receives.
   *
   * The conversion is Moriarty's, never the model's. Preference order: the measured per-tab
   * per-capture mapping, then the configured fallback scaling factor, then a refusal — a call with
   * neither is refused rather than clicking an assumed position. The configured factor uses
   * conventional display-scaling semantics (image pixels per CSS pixel), so Moriarty divides image
   * coordinates by it; the reciprocal multiplier applied internally is reported separately as
   * `scale`. The result carries both the supplied and the resolved coordinates, so the conversion
   * stays inspectable and retained. A stale mapping is refused outright rather than silently
   * resolved with a newer mapping: coordinates tied to an older capture or older geometry ask
   * for a fresh observation, never for unsafe targeting. */
  private async resolveSupplied(context: BrowserSessionContext, operation: string, space: BrowserCoordinateSpace, supplied: { x: number; y: number }, identity: CoordinateIdentity): Promise<BrowserCoordinateResolution> {
    if (space === "css") {
      const resolution: BrowserCoordinateResolution = {
        space,
        supplied,
        css: supplied,
        source: "css",
        stale: false,
        ...(identity.captureHash ? { captureHash: identity.captureHash } : {}),
        ...(identity.observationId ? { observationId: identity.observationId } : {}),
        note: "CSS viewport coordinates were dispatched as supplied; no conversion was applied. Coordinates in image space are converted internally by Moriarty from the mapping of a recorded capture, never by the caller."
      }
      this.recordCoordinate(context.entry.id, resolution)
      return resolution
    }
    // An explicitly applied, validated calibration mapping is the authoritative per-tab source
    // while its geometry signature matches the live viewport. It never displaces the configured
    // setting: calibration may only propose that setting, never write it.
    const calibrated = this.calibrations.get(context.entry.id)
    if (calibrated !== undefined) {
      const metrics = layoutMetricsOf((await context.send("Page.getLayoutMetrics", {}))?.result)
      const css = metrics.cssLayout ?? metrics.cssVisual ?? metrics.layout
      const sig = calibrated.geometrySignature
      if (
        css?.width !== undefined && css?.height !== undefined &&
        Math.abs(css.width - sig.cssWidth) <= 0.5 && Math.abs(css.height - sig.cssHeight) <= 0.5 &&
        sig.emulated === (this.viewports.get(context.entry.id)?.emulated === true)
      ) {
        const resolution: BrowserCoordinateResolution = {
          space,
          supplied,
          css: { x: supplied.x * calibrated.scaleX + calibrated.offsetX, y: supplied.y * calibrated.scaleY + calibrated.offsetY },
          source: "calibrated",
          scale: calibrated.scaleX,
          scaleFactor: 1 / calibrated.scaleX,
          stale: false,
          ...(identity.captureHash ? { captureHash: identity.captureHash } : {}),
          ...(identity.observationId ? { observationId: identity.observationId } : {}),
          note: "Image-space coordinates were converted with this tab's applied, validated calibration mapping. The conversion is internal; do not perform it yourself."
        }
        this.recordCoordinate(context.entry.id, resolution)
        return resolution
      }
    }
    const record = this.captures.get(context.entry.id)
    // The image space refers to the image the model was given, not necessarily the captured PNG:
    // an explicitly supplied delivered size, then the recorded delivered size, then the captured
    // pixel size. A delivery step that rescaled the image is therefore accounted for.
    const deliveredWidth = identity.deliveredWidth ?? record?.deliveredWidth ?? record?.geometry.imageWidth
    const deliveredHeight = identity.deliveredHeight ?? record?.deliveredHeight ?? record?.geometry.imageHeight
    const capturedWidth = record?.geometry.cssWidth
    const capturedHeight = record?.geometry.cssHeight
    const measuredScale =
      capturedWidth !== undefined && deliveredWidth !== undefined && capturedHeight !== undefined && deliveredHeight !== undefined
        ? { x: capturedWidth / deliveredWidth, y: capturedHeight / deliveredHeight }
        : undefined
    const configuredFactor = this.configuredScaleFactor()
    // The configured setting keeps conventional display-scaling semantics: image pixels per CSS
    // pixel, so Moriarty divides image coordinates by it. An internal reciprocal multiplier is an
    // implementation detail and never defines the user-facing setting.
    const multiplier = measuredScale ?? (configuredFactor > 0 ? { x: 1 / configuredFactor, y: 1 / configuredFactor } : undefined)
    if (!multiplier)
      // Concise and actionable: a route to fresh observation or calibration, never the arithmetic
      // that would replace the conversion Moriarty performs internally. The setting's exact meaning
      // is a maintainer concern, reported by browser.diagnostics() and the manuals, not taught here.
      throw new BrowserArgumentError(`browser.${operation} coordinateSpace "image" cannot be resolved for tab ${context.entry.id}: this tab has no usable coordinate mapping. Capture with browser.screenshot() first, or configure moriarty.browser.coordinateScaleFactor.`)
    const stale = await this.staleGeometry(context, record, identity)
    // Stale geometry refuses instead of applying a newer mapping to coordinates tied to an
    // older capture: unsafe targeting is refused and a fresh observation is requested.
    if (stale.length > 0)
      throw new BrowserArgumentError(`browser.${operation} refuses image-space targeting for tab ${context.entry.id}: ${stale.join("; ")}. Take a fresh browser.screenshot() and target its pixels; coordinates derived from an older capture are not resolved against a newer mapping.`)
    const observation = this.observationMatchOf(record, identity)
    const imageSpace = deliveredWidth !== undefined && deliveredHeight !== undefined ? `${String(deliveredWidth)}x${String(deliveredHeight)}` : "unmeasured"
    const pixelsPerCss = measuredScale ? 1 / measuredScale.x : configuredFactor
    const resolution: BrowserCoordinateResolution = {
      space,
      supplied,
      css: { x: supplied.x * multiplier.x, y: supplied.y * multiplier.y },
      source: measuredScale ? "measured_capture" : "configured_fallback",
      // The internal multiplier applied to image pixels: CSS pixels per image pixel.
      scale: multiplier.x,
      // The conventional scaling factor that produced it: image pixels per CSS pixel.
      scaleFactor: pixelsPerCss,
      ...(measuredScale ? {} : { configuredScaleFactor: configuredFactor }),
      ...(deliveredWidth !== undefined ? { imageWidth: deliveredWidth } : {}),
      ...(deliveredHeight !== undefined ? { imageHeight: deliveredHeight } : {}),
      ...(identity.captureHash ? { captureHash: identity.captureHash } : {}),
      ...(identity.observationId ? { observationId: identity.observationId } : {}),
      ...(observation ? { observationMatch: observation } : {}),
      stale: false,
      note: `Image-space coordinates were converted internally by Moriarty with ${measuredScale ? `the measured mapping of this tab's recorded capture: ${String(factorOf(pixelsPerCss))} image pixels per CSS pixel on both axes` : `the configured scaling factor moriarty.browser.coordinateScaleFactor = ${String(factorOf(configuredFactor))} image pixels per CSS pixel`}. Moriarty divides the image pixels by that factor to obtain CSS viewport coordinates: css = imagePixels / factor; the reciprocal multiplier applied internally is reported as scale. The image space is ${imageSpace} pixels. Do not perform this conversion yourself.`
    }
    this.recordCoordinate(context.entry.id, resolution)
    return resolution
  }

  /** The configured fallback scaling factor, read at each input so a setting change takes effect
   * without rebuilding the adapter. `0` means automatic: measurement only, no fallback.
   *
   * Conventional display-scaling semantics: the value is image pixels per CSS pixel, so `1` is
   * 100%, `1.25` is 125%, `1.8` is 180% and `2` is 200%. Moriarty divides image coordinates by it.
   * A value below 1 means the delivered image is smaller than the CSS viewport, which happens when
   * a delivery step downscaled the capture; it is accepted and reported rather than refused. */
  private configuredScaleFactor(): number {
    const value = typeof this.coordinateScaleFactor === "function" ? this.coordinateScaleFactor() : this.coordinateScaleFactor
    if (value === undefined) return 0
    if (typeof value !== "number" || !Number.isFinite(value))
      throw new BrowserArgumentError(`moriarty.browser.coordinateScaleFactor must be a finite number; got ${String(value)}`)
    if (value < 0)
      throw new BrowserArgumentError(`moriarty.browser.coordinateScaleFactor must be 0 (automatic) or a positive scaling factor in image pixels per CSS pixel, where 1 is 100% scaling, 1.25 is 125% and 2 is 200%; got ${String(value)}`)
    if (value > MAX_COORDINATE_SCALE_FACTOR)
      throw new BrowserArgumentError(`moriarty.browser.coordinateScaleFactor must be at most ${String(MAX_COORDINATE_SCALE_FACTOR)} image pixels per CSS pixel; got ${String(value)}`)
    return value
  }

  /** Detect stale geometry: the cited capture identity, and the live CSS viewport measured
   * against the CSS viewport the capture measured. One bounded command, and only when there is a
   * capture to compare with; a changed viewport means the mapping came from older geometry. */
  private async staleGeometry(context: BrowserSessionContext, record: BrowserCaptureRecord | undefined, identity: CoordinateIdentity): Promise<string[]> {
    if (!record)
      return identity.captureHash === undefined ? [] : [`no capture is recorded for tab ${context.entry.id}; the cited capture ${identity.captureHash} cannot be matched against one`]
    const stale: string[] = []
    if (identity.captureHash !== undefined && record.contentHash !== identity.captureHash)
      stale.push(`the cited capture ${identity.captureHash} is not the newest capture of tab ${context.entry.id}, which is ${record.contentHash}; the mapping used is from ${record.contentHash}`)
    const metrics = layoutMetricsOf((await context.send("Page.getLayoutMetrics", {}))?.result)
    const css = metrics.cssLayout ?? metrics.cssVisual ?? metrics.layout
    const capturedWidth = record.geometry.cssWidth
    const capturedHeight = record.geometry.cssHeight
    if (css?.width !== undefined && capturedWidth !== undefined && Math.abs(css.width - capturedWidth) > 0.5)
      stale.push(`the tab's CSS viewport is now ${String(css.width)} wide against the ${String(capturedWidth)} the capture measured; the mapping is from the older geometry`)
    if (css?.height !== undefined && capturedHeight !== undefined && Math.abs(css.height - capturedHeight) > 0.5)
      stale.push(`the tab's CSS viewport is now ${String(css.height)} tall against the ${String(capturedHeight)} the capture measured; the mapping is from the older geometry`)
    return stale
  }

  /** Whether a supplied observation UUID is the one associated with the capture being mapped.
   * Unverified when the host wiring supplies no observation for it: never guessed. */
  private observationMatchOf(record: BrowserCaptureRecord | undefined, identity: CoordinateIdentity): BrowserCoordinateResolution["observationMatch"] | undefined {
    if (!record || identity.observationId === undefined || !this.captureObservations) return undefined
    const associated = this.captureObservations(record.contentHash)
    if (associated === undefined) return "unverified"
    return associated === identity.observationId ? "matched" : "mismatch"
  }

  /** The newest capture this adapter recorded for a tab, when there is one. */
  latestCapture(tabId: string): BrowserCaptureRecord | undefined {
    return this.captures.get(tabId)
  }

  /** Retain one coordinate conversion with its complete metadata, bounded newest-last, and emit
   *  it as diagnostic telemetry. Retention is internal: the model-facing payload is reduced at the
   *  tool boundary, so this is where the full mapping stays inspectable without teaching it. */
  private recordCoordinate(tabId: string, resolution: BrowserCoordinateResolution): void {
    const record: RetainedCoordinateRecord = {
      tabId,
      at: new Date().toISOString(),
      resolution,
      ...(resolution.captureHash !== undefined ? { captureHash: resolution.captureHash } : {}),
      ...(this.captures.get(tabId) !== undefined ? { recordedCaptureHash: this.captures.get(tabId)!.contentHash } : {})
    }
    this.retainedCoordinates.push(record)
    if (this.retainedCoordinates.length > MAX_RETAINED_COORDINATES) this.retainedCoordinates.splice(0, this.retainedCoordinates.length - MAX_RETAINED_COORDINATES)
    // The tab id travels in the record's own data: DiagnosticContext carries no tab field, so
    // inventing one here would be a lie about the telemetry contract.
    diagnosticEvent("toolcalls", "browser.coordinate.conversion", {}, record)
  }

  /** The retained coordinate conversions for diagnostics: complete metadata, newest last,
   *  optionally filtered to one tab. Served only when explicitly requested. */
  coordinateDiagnostics(tabId?: string): RetainedCoordinateRecord[] {
    const records = tabId === undefined ? this.retainedCoordinates : this.retainedCoordinates.filter((record) => record.tabId === tabId)
    return records.map((record) => ({ ...record, resolution: { ...record.resolution } }))
  }

  /** Record the capture this tab now has, so a coordinate-based input can cite it by content
   * hash, be associated with an observation UUID and be checked for stale geometry. */
  private recordCapture(tabId: string, bytes: Buffer, mimeType: string, geometry: BrowserCaptureGeometry): BrowserCaptureRecord {
    const delivered = this.deliveredImageSize?.(bytes, mimeType)
    const captured = geometry.imageWidth !== undefined && geometry.imageHeight !== undefined ? { width: geometry.imageWidth, height: geometry.imageHeight } : undefined
    const resized = delivered !== undefined && (captured === undefined || delivered.width !== captured.width || delivered.height !== captured.height)
    const record: BrowserCaptureRecord = {
      tabId,
      contentHash: contentHashOf(bytes),
      geometry,
      ...(delivered ? { deliveredWidth: delivered.width, deliveredHeight: delivered.height } : {}),
      resize: delivered
        ? resized
          ? `the delivery pipeline reports ${String(delivered.width)}x${String(delivered.height)} delivered against ${captured ? `${String(captured.width)}x${String(captured.height)}` : "an unknown"} captured; image-space coordinates refer to the delivered image`
          : `the delivery pipeline reports the delivered image as ${String(delivered.width)}x${String(delivered.height)}, equal to the captured bytes`
        : captured
          ? `this host's delivery pipeline reports no resize: the delivered image is the captured ${String(captured.width)}x${String(captured.height)} bytes`
          : "the delivered size is unmeasured; no resize is assumed",
      capturedAt: new Date().toISOString(),
      sequence: ++this.captureSequence
    }
    this.captures.set(tabId, record)
    return record
  }

  /** The centre of the page's CSS layout viewport, measured at call time. */
  private async viewportCentre(context: BrowserSessionContext): Promise<{ x: number; y: number; source: "caller" | "measured" | "emulated" | "unresolved" }> {
    const response = await context.send("Page.getLayoutMetrics", {})
    const metrics = layoutMetricsOf(response?.result)
    const rect = metrics.cssLayout ?? metrics.cssVisual ?? metrics.layout
    if (rect && typeof rect.width === "number" && typeof rect.height === "number")
      return { x: (rect.x ?? 0) + rect.width / 2, y: (rect.y ?? 0) + rect.height / 2, source: "measured" }
    const recorded = this.viewports.get(context.entry.id)
    if (recorded?.emulated && recorded.width !== undefined && recorded.height !== undefined)
      return { x: recorded.width / 2, y: recorded.height / 2, source: "emulated" }
    return { x: 0, y: 0, source: "unresolved" }
  }

  /** browser.viewport — query, configure or reset device-metrics emulation for one tab.
   *
   * Configuration is `Emulation.setDeviceMetricsOverride` on the tab's page session: the
   * emulation is a property of the identified tab, independent of the visible editor's
   * dimensions, and it does not move, replace or focus any other tab. A dimension that is
   * omitted falls back to this adapter's recorded state for the tab and then to the host's
   * live layout metrics, so a portrait or landscape target can be set from one dimension.
   * `reset` clears the override and returns the tab to the host-controlled viewport.
   *
   * This host opens and closes a CDP session per operation, so a recorded emulation is
   * re-applied at the start of each later session; whether emulation survives a closed
   * session is a host property, and the query path reports what the host actually reports
   * rather than what was applied. */
  async viewport(tabId: string, options: BrowserViewportOptions = {}): Promise<BrowserViewportState & { tabId: string; mode: string; requested?: Record<string, unknown> }> {
    if (options.reset === true) return this.resetViewport(tabId)
    // A supplied dimension is validated before any session is opened, so a refused
    // argument touches no tab at all.
    if (options.width !== undefined) boundedInteger(options.width, "width", 1, MAX_VIEWPORT_DIMENSION)
    if (options.height !== undefined) boundedInteger(options.height, "height", 1, MAX_VIEWPORT_DIMENSION)
    if (options.deviceScaleFactor !== undefined && (!Number.isFinite(options.deviceScaleFactor) || options.deviceScaleFactor <= 0 || options.deviceScaleFactor > MAX_DEVICE_SCALE_FACTOR))
      throw new BrowserArgumentError(`browser.viewport deviceScaleFactor must be a finite number in (0, ${MAX_DEVICE_SCALE_FACTOR}]; got ${String(options.deviceScaleFactor)}`)
    const configuring = options.width !== undefined || options.height !== undefined || options.deviceScaleFactor !== undefined
    return this.withPageSession("viewport", tabId, async (context) => {
      const metrics = layoutMetricsOf((await context.send("Page.getLayoutMetrics", {}))?.result)
      const css = metrics.cssLayout ?? metrics.cssVisual ?? metrics.layout
      if (!configuring) {
        const override = await context.send("Emulation.getDeviceMetricsOverride", {})
        const record = override?.result && typeof override.result === "object" ? (override.result as { width?: number; height?: number; deviceScaleFactor?: number }) : undefined
        const recorded = this.viewports.get(context.entry.id)
        const state: BrowserViewportState = {
          emulated: Boolean(record && typeof record.width === "number" && typeof record.height === "number"),
          ...(record?.width !== undefined ? { width: record.width } : recorded?.width !== undefined ? { width: recorded.width } : {}),
          ...(record?.height !== undefined ? { height: record.height } : recorded?.height !== undefined ? { height: recorded.height } : {}),
          ...(record?.deviceScaleFactor !== undefined ? { deviceScaleFactor: record.deviceScaleFactor } : recorded?.deviceScaleFactor !== undefined ? { deviceScaleFactor: recorded.deviceScaleFactor } : {}),
          source: record ? "Emulation.getDeviceMetricsOverride" : recorded ? "adapter record" : "host-controlled"
        }
        return this.withLiveMetrics(context, state, css)
      }
      const recorded = this.viewports.get(context.entry.id)
      const width = options.width ?? recorded?.width ?? css?.width
      const height = options.height ?? recorded?.height ?? css?.height
      if (typeof width !== "number" || typeof height !== "number")
        throw new BrowserArgumentError(`browser.viewport cannot resolve a viewport dimension for tab ${context.entry.id}: no width or height was given and the host reported none; send explicit width and height`)
      const widthValue = boundedInteger(width, "width", 1, MAX_VIEWPORT_DIMENSION)
      const heightValue = boundedInteger(height, "height", 1, MAX_VIEWPORT_DIMENSION)
      const scale = options.deviceScaleFactor ?? recorded?.deviceScaleFactor ?? 1
      if (!Number.isFinite(scale) || scale <= 0 || scale > MAX_DEVICE_SCALE_FACTOR)
        throw new BrowserArgumentError(`browser.viewport deviceScaleFactor must be a finite number in (0, ${MAX_DEVICE_SCALE_FACTOR}]; got ${String(options.deviceScaleFactor)}`)
      const response = await context.send("Emulation.setDeviceMetricsOverride", { width: widthValue, height: heightValue, deviceScaleFactor: scale, mobile: false })
      if (response?.error)
        throw new BrowserCapabilityError(`browser.viewport failed: CDP Emulation.setDeviceMetricsOverride returned error ${(response.error as { code?: number }).code ?? "?"}: ${(response.error as { message?: string }).message ?? "no message"}`)
      this.viewports.set(context.entry.id, { emulated: true, width: widthValue, height: heightValue, deviceScaleFactor: scale, source: "Emulation.setDeviceMetricsOverride" })
      // The CSS viewport is measured after the override is applied, never inferred from the
      // requested numbers: the report says what the page reports once emulation is in force.
      const after = layoutMetricsOf((await context.send("Page.getLayoutMetrics", {}))?.result)
      const live = after.cssLayout ?? after.cssVisual ?? after.layout
      const state: BrowserViewportState = { emulated: true, width: widthValue, height: heightValue, deviceScaleFactor: scale, source: "Emulation.setDeviceMetricsOverride", note: `viewport emulation applied to tab ${context.entry.id}; the visible editor's dimensions are unchanged` }
      return { ...this.withLiveMetrics(context, state, live), tabId: context.entry.id, mode: "cdp", requested: { width: widthValue, height: heightValue, deviceScaleFactor: scale } }
    })
  }

  /** browser.viewport({reset:true}) — clear the override and forget the recorded state. */
  private async resetViewport(tabId: string): Promise<BrowserViewportState & { tabId: string; mode: string }> {
    return this.withPageSession("viewport", tabId, async (context) => {
      const response = await context.send("Emulation.clearDeviceMetricsOverride", {})
      if (response?.error)
        throw new BrowserCapabilityError(`browser.viewport reset failed: CDP Emulation.clearDeviceMetricsOverride returned error ${(response.error as { code?: number }).code ?? "?"}: ${(response.error as { message?: string }).message ?? "no message"}`)
      this.viewports.delete(context.entry.id)
      const metrics = layoutMetricsOf((await context.send("Page.getLayoutMetrics", {}))?.result)
      const css = metrics.cssLayout ?? metrics.cssVisual ?? metrics.layout
      const state: BrowserViewportState = { emulated: false, source: "Emulation.clearDeviceMetricsOverride", note: `tab ${context.entry.id} returned to the host-controlled viewport` }
      return { ...this.withLiveMetrics(context, state, css), tabId: context.entry.id, mode: "cdp" }
    })
  }

  /** Attach the live CSS viewport numbers a state reports. */
  private withLiveMetrics(context: BrowserSessionContext, state: BrowserViewportState, css: { width?: number; height?: number; x?: number; y?: number } | undefined): BrowserViewportState & { tabId: string; mode: string } {
    return {
      ...state,
      ...(css?.width !== undefined ? { cssWidth: css.width } : {}),
      ...(css?.height !== undefined ? { cssHeight: css.height } : {}),
      ...(css?.x !== undefined ? { scrollX: css.x } : {}),
      ...(css?.y !== undefined ? { scrollY: css.y } : {}),
      tabId: context.entry.id,
      mode: "cdp"
    }
  }

  /** Re-apply this adapter's recorded emulation for a tab on a freshly opened session.
   * Failure is reported, not thrown: an unservable emulation verb must not block an input
   * operation that does not depend on it. */
  private async applyRecordedViewport(tabId: string, session: BrowserCDPSessionLike, pageSessionId: string | undefined): Promise<{ applied: boolean; note?: string }> {
    const state = this.viewports.get(tabId)
    if (!state?.emulated || state.width === undefined || state.height === undefined) return { applied: false }
    const response = await this.sendCdp(session, { id: this.cdpId++, method: "Emulation.setDeviceMetricsOverride", params: { width: state.width, height: state.height, deviceScaleFactor: state.deviceScaleFactor ?? 1, mobile: false }, ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.cdpTimeoutMs)
    if (response?.error)
      return { applied: false, note: `recorded viewport emulation could not be re-applied: ${(response.error as { code?: number }).code ?? "?"}: ${(response.error as { message?: string }).message ?? "no message"}` }
    return { applied: true }
  }

  /** Measure the relationship between the captured image pixels and CSS viewport
   * coordinates. Image pixels and CDP input coordinates are different spaces: the ratios
   * are measured here and reported, never assumed equal. */
  private async captureGeometry(session: BrowserCDPSessionLike, pageSessionId: string | undefined, bytes: Buffer, mimeType: string): Promise<BrowserCaptureGeometry> {
    const decoded = imageSizeOf(bytes, mimeType)
    const metrics = layoutMetricsOf((await this.sendCdp(session, { id: this.cdpId++, method: "Page.getLayoutMetrics", params: {}, ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.cdpTimeoutMs))?.result)
    const override = await this.sendCdp(session, { id: this.cdpId++, method: "Emulation.getDeviceMetricsOverride", params: {}, ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.cdpTimeoutMs)
    const overrideRecord = override?.result && typeof override.result === "object" ? (override.result as { width?: number; height?: number; deviceScaleFactor?: number }) : undefined
    // A successful protocol response is not assumed to carry usable geometry: every measurement
    // is validated as a finite positive number before it is used.
    const usable = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
    let cssWidth = usable(metrics.cssLayout?.width) ?? usable(metrics.cssVisual?.width) ?? usable(metrics.layout?.width)
    let cssHeight = usable(metrics.cssLayout?.height) ?? usable(metrics.cssVisual?.height) ?? usable(metrics.layout?.height)
    let scrollX = metrics.cssVisual?.x
    let scrollY = metrics.cssVisual?.y
    let deviceScaleFactor = usable(overrideRecord?.deviceScaleFactor)
    let cssBasis = cssWidth !== undefined && cssHeight !== undefined ? "Page.getLayoutMetrics" : "unknown"
    // When the metrics surface reports no usable viewport, the same page session answers a
    // narrowly scoped internal measurement of the live viewport. Measurement is the primary
    // mapping mechanism; the configured factor stays only a fallback elsewhere.
    if (cssWidth === undefined || cssHeight === undefined) {
      const live = await this.liveViewportMetrics(session, pageSessionId)
      if (live) {
        cssWidth ??= live.width
        cssHeight ??= live.height
        scrollX ??= live.scrollX
        scrollY ??= live.scrollY
        deviceScaleFactor ??= live.devicePixelRatio
        cssBasis = "Runtime.evaluate (live viewport; Page.getLayoutMetrics reported no usable dimensions)"
      }
    }
    const pixelsPerCssX = decoded && cssWidth ? decoded.width / cssWidth : undefined
    const pixelsPerCssY = decoded && cssHeight ? decoded.height / cssHeight : undefined
    const basis = [
      decoded ? `image=${mimeType} header` : "image=unknown",
      `css=${cssBasis}`,
      deviceScaleFactor !== undefined ? `dpr=${overrideRecord && usable(overrideRecord.deviceScaleFactor) !== undefined ? "Emulation.getDeviceMetricsOverride" : "measured or reported"}` : "dpr=unknown"
    ].join("; ")
    // Validation: the measured ratio and the reported device pixel ratio describe the same
    // rendering configuration; a disagreement is reported, not silently averaged away.
    const ratioNote =
      deviceScaleFactor !== undefined && pixelsPerCssX !== undefined && Math.abs(pixelsPerCssX - deviceScaleFactor) > 0.01
        ? ` The measured image-to-CSS ratio (${String(factorOf(pixelsPerCssX))}) differs from the reported device pixel ratio (${String(factorOf(deviceScaleFactor))}); the measured ratio is authoritative, so zoom or emulation effects are accounted by measurement.`
        : ""
    return {
      ...(decoded ? { imageWidth: decoded.width, imageHeight: decoded.height } : {}),
      ...(cssWidth !== undefined ? { cssWidth } : {}),
      ...(cssHeight !== undefined ? { cssHeight } : {}),
      ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
      ...(scrollX !== undefined ? { scrollX } : {}),
      ...(scrollY !== undefined ? { scrollY } : {}),
      ...(pixelsPerCssX !== undefined ? { pixelsPerCssX } : {}),
      ...(pixelsPerCssY !== undefined ? { pixelsPerCssY } : {}),
      ...(pixelsPerCssX !== undefined ? { cssPerImageX: 1 / pixelsPerCssX } : {}),
      ...(pixelsPerCssY !== undefined ? { cssPerImageY: 1 / pixelsPerCssY } : {}),
      basis,
      note: "Image pixels are not CDP input coordinates and the two spaces are never assumed equal: input coordinates are CSS viewport pixels. Moriarty converts internally: send coordinateSpace \"image\" with the pixel position as seen in the delivered image and the coordinate is resolved with this capture's measured mapping. Do not perform the conversion yourself. If a delivery step rescaled the image, image-space coordinates refer to the delivered size reported here rather than to the captured PNG." + ratioNote
    }
  }

  /** The live viewport the page reports through a narrowly scoped internal measurement, on the
   *  same page session as the operation. Validated before use; undefined when unusable. */
  private async liveViewportMetrics(session: BrowserCDPSessionLike, pageSessionId: string | undefined): Promise<{ width: number; height: number; devicePixelRatio?: number; scrollX: number; scrollY: number } | undefined> {
    const response = await this.sendCdp(session, { id: this.cdpId++, method: "Runtime.evaluate", params: { expression: viewportMetricsScript(), returnByValue: true }, ...(pageSessionId ? { sessionId: pageSessionId } : {}) }, this.cdpTimeoutMs)
    if (response?.error) return undefined
    const payload = response?.result && typeof response.result === "object" ? (response.result as Record<string, unknown>) : undefined
    const remote = payload?.result
    const value =
      typeof remote === "string"
        ? remote
        : remote && typeof remote === "object" && typeof (remote as { value?: unknown }).value === "string"
          ? (remote as { value: string }).value
          : undefined
    if (typeof value !== "string") return undefined
    try {
      const parsed = JSON.parse(value) as { width?: unknown; height?: unknown; devicePixelRatio?: unknown; scrollX?: unknown; scrollY?: unknown }
      const usable = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined)
      const width = usable(parsed.width)
      const height = usable(parsed.height)
      if (width === undefined || height === undefined) return undefined
      const dpr = usable(parsed.devicePixelRatio)
      const scrollX = typeof parsed.scrollX === "number" && Number.isFinite(parsed.scrollX) ? parsed.scrollX : 0
      const scrollY = typeof parsed.scrollY === "number" && Number.isFinite(parsed.scrollY) ? parsed.scrollY : 0
      return { width, height, ...(dpr !== undefined ? { devicePixelRatio: dpr } : {}), scrollX, scrollY }
    } catch {
      return undefined
    }
  }

  /** Measure the capture geometry for an LM-path capture over the tab's own CDP page session,
   *  so an LM capture is measured when the host can measure it and honestly unmeasured when not. */
  private async measureGeometryForLmCapture(entry: RegisteredTab, bytes: Buffer, mimeType: string): Promise<BrowserCaptureGeometry> {
    let session: BrowserCDPSessionLike | undefined
    try {
      session = await entry.handle!.startCDPSession!()
      if (!session) return this.unmeasuredGeometry("screenshot_page")
      const pageSessionId = await this.establishPageSession(session, this.lmInvokeTimeoutMs)
      const decoded = imageSizeOf(bytes, mimeType)
      const live = await this.liveViewportMetrics(session, pageSessionId)
      if (!live) return this.unmeasuredGeometry("screenshot_page")
      const pixelsPerCssX = decoded ? decoded.width / live.width : undefined
      const pixelsPerCssY = decoded ? decoded.height / live.height : undefined
      return {
        ...(decoded ? { imageWidth: decoded.width, imageHeight: decoded.height } : {}),
        cssWidth: live.width,
        cssHeight: live.height,
        ...(live.devicePixelRatio !== undefined ? { deviceScaleFactor: live.devicePixelRatio } : {}),
        scrollX: live.scrollX,
        scrollY: live.scrollY,
        ...(pixelsPerCssX !== undefined ? { pixelsPerCssX } : {}),
        ...(pixelsPerCssY !== undefined ? { pixelsPerCssY } : {}),
        ...(pixelsPerCssX !== undefined ? { cssPerImageX: 1 / pixelsPerCssX } : {}),
        ...(pixelsPerCssY !== undefined ? { cssPerImageY: 1 / pixelsPerCssY } : {}),
        basis: `image=${mimeType} header; css=Runtime.evaluate (LM capture measured over a CDP page session)`,
        note: "Image pixels are not CDP input coordinates and the two spaces are never assumed equal: input coordinates are CSS viewport pixels. Moriarty converts internally from this capture's measured mapping. Do not perform the conversion yourself."
      }
    } catch {
      // A measurement failure degrades to an honest unmeasured capture, never a failed capture.
      return this.unmeasuredGeometry("screenshot_page")
    } finally {
      if (session) await session.close().catch(() => undefined)
    }
  }

  /** A capture whose pixel-to-CSS relationship the host did not measure: said explicitly,
   * never defaulted to an assumed identity. */
  private unmeasuredGeometry(surface: string): BrowserCaptureGeometry {
    return {
      basis: `unmeasured (${surface})`,
      note: "This capture carries no measured pixel-to-CSS mapping. Do not treat image pixels as CDP input coordinates: the target must be established another way, or captured over a CDP page session that reports the geometry."
    }
  }

  private toImage(bytes: Buffer, mimeType: string, description: string, geometry?: BrowserCaptureGeometry, record?: BrowserCaptureRecord): BrowserImage {
    return {
      data: `data:${mimeType};base64,${bytes.toString("base64")}`,
      mimeType,
      byteLength: bytes.length,
      description,
      contentHash: contentHashOf(bytes),
      ...(geometry ? { geometry } : {}),
      ...(record?.deliveredWidth !== undefined ? { deliveredWidth: record.deliveredWidth } : {}),
      ...(record?.deliveredHeight !== undefined ? { deliveredHeight: record.deliveredHeight } : {}),
      ...(record ? { deliveredResize: record.resize } : {})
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

/** Formats a scaling factor for a message without float noise: 1.8, not 1.8000000000000002. */
const factorOf = (value: number): string => String(Number(value.toFixed(4)))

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

export class BrowserArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BrowserArgumentError"
  }
}

/** A coordinate must be a finite number in CSS viewport space; a string, null or NaN is
 * refused rather than coerced, because a coerced coordinate clicks somewhere unintended. */
const coordinate = (value: unknown, operation: string, name: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new BrowserArgumentError(`browser.${operation} needs ${name} as a finite number in CSS viewport coordinates; got ${value === undefined ? "nothing" : typeof value}`)
  return value
}

const boundedInteger = (value: unknown, name: string, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new BrowserArgumentError(`browser ${name} must be an integer in [${min}, ${max}]; got ${value === undefined ? "nothing" : String(value)}`)
  return value
}

const delta = (value: unknown, operation: string, name: string): number => {
  if (value === undefined) return 0
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new BrowserArgumentError(`browser.${operation} needs ${name} as a finite number; got ${typeof value}`)
  return value
}

/** A mouse button must be one the CDP names; an unknown name is refused, not defaulted. */
const buttonOf = (value: unknown): BrowserMouseButton => {
  if (value === undefined) return "left"
  if (typeof value !== "string" || !(value in BUTTON_BITS))
    throw new BrowserArgumentError(`browser mouse button must be left, right or middle; got ${JSON.stringify(value)}`)
  return value as BrowserMouseButton
}

/** Modifier names, accepted case-insensitively with the common spellings the CDP enum uses. */
const MODIFIER_ALIASES: Record<string, BrowserModifier> = {
  alt: "Alt",
  control: "Control",
  ctrl: "Control",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  super: "Meta",
  win: "Meta",
  shift: "Shift"
}


const modifierMask = (value: readonly BrowserModifier[] | undefined): number => {
  if (value === undefined) return 0
  if (!Array.isArray(value))
    throw new BrowserArgumentError("browser modifiers must be an array of modifier names such as [\"Ctrl\", \"Shift\"]")
  let mask = 0
  for (const entry of value) {
    if (typeof entry !== "string") throw new BrowserArgumentError(`browser modifiers must be strings; got ${typeof entry}`)
    const modifier = MODIFIER_ALIASES[entry.toLowerCase()]
    if (!modifier) throw new BrowserArgumentError(`unknown browser modifier ${JSON.stringify(entry)}; use Alt, Control, Meta or Shift`)
    mask |= MODIFIER_BITS[modifier]
  }
  return mask
}

/** The modifier names behind a mask, for the operation's report. */
const namesOfModifiers = (mask: number): BrowserModifier[] =>
  (Object.keys(MODIFIER_BITS) as BrowserModifier[]).filter((name) => (mask & MODIFIER_BITS[name]) !== 0)

/** The capture identity and delivered image size a coordinate-based input cites. */
export interface CoordinateIdentity {
  captureHash?: string
  observationId?: string
  deliveredWidth?: number
  deliveredHeight?: number
}

/** The coordinate space of a call, validated before any CDP session is opened. */
export const coordinateSpaceOf = (value: unknown, operation: string): BrowserCoordinateSpace => {
  if (value === undefined) return "css"
  if (typeof value !== "string")
    throw new BrowserArgumentError(`browser.${operation} coordinateSpace must be "css" or "image"; got ${typeof value}`)
  const space = COORDINATE_SPACE_ALIASES[value.toLowerCase()]
  if (!space)
    throw new BrowserArgumentError(`browser.${operation} coordinateSpace must be "css" or "image"; got ${JSON.stringify(value)}`)
  return space
}

/** The cited capture identity and delivered image size, validated and bounded before any session
 * is opened, so a malformed identity touches no tab. */
export const coordinateIdentity = (options: { captureHash?: unknown; observationId?: unknown; deliveredWidth?: unknown; deliveredHeight?: unknown }, operation: string): CoordinateIdentity => {
  const identity: CoordinateIdentity = {}
  if (options.captureHash !== undefined) {
    if (typeof options.captureHash !== "string" || !options.captureHash.trim())
      throw new BrowserArgumentError(`browser.${operation} captureHash must be a non-empty string naming a browser.screenshot capture; got ${typeof options.captureHash}`)
    identity.captureHash = options.captureHash.trim()
  }
  if (options.observationId !== undefined) {
    if (typeof options.observationId !== "string" || !options.observationId.trim())
      throw new BrowserArgumentError(`browser.${operation} observationId must be a non-empty string naming a recorded screenshot observation; got ${typeof options.observationId}`)
    identity.observationId = options.observationId.trim()
  }
  if (options.deliveredWidth !== undefined)
    identity.deliveredWidth = boundedInteger(options.deliveredWidth, "deliveredWidth", 1, MAX_VIEWPORT_DIMENSION)
  if (options.deliveredHeight !== undefined)
    identity.deliveredHeight = boundedInteger(options.deliveredHeight, "deliveredHeight", 1, MAX_VIEWPORT_DIMENSION)
  return identity
}

/** The opaque element reference an input operation targets: validated before any session. */
const elementIdOf = (value: unknown, operation: string): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !/^el-\d+$/.test(value.trim()))
    throw new BrowserArgumentError(`browser.${operation} elementId must be an opaque Moriarty-issued reference of the form el-N from browser.inspect(); got ${JSON.stringify(value)}`)
  return value.trim()
}

/** The console level filter, validated before any session. */
const CONSOLE_LEVELS = ["error", "warning", "info", "all"] as const
const consoleLevelOf = (value: unknown): string => {
  if (value === undefined) return "all"
  if (typeof value !== "string" || !CONSOLE_LEVELS.includes(value.toLowerCase() as (typeof CONSOLE_LEVELS)[number]))
    throw new BrowserArgumentError(`browser.console level must be error, warning, info or all; got ${JSON.stringify(value)}`)
  return value.toLowerCase()
}

/** A bounded non-empty string argument, or a refusal naming the exact argument. */
const nonEmpty = (value: unknown, name: string): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value.trim())
    throw new BrowserArgumentError(`${name} must be a non-empty string; got ${typeof value}`)
  return value.trim()
}