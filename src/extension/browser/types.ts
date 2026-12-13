/**
 * The native integrated browser surface a Moriarty browser adapter works against.
 *
 * Nothing here names a provider, Copilot, Strata or any inference backend: the adapter
 * talks only to what the host editor exposes. Two host surfaces are described:
 *
 * 1. The proposed `browser` extension API (`enabledApiProposals: ["browser"]`):
 *    `window.browserTabs`, `window.openBrowserTab`, `BrowserTab.close()` and the
 *    per-tab CDP session. Present in VS Code 1.149 and VSCodium 1.143 bundles.
 * 2. The native language-model browser tools (`vscode.lm.tools` / `vscode.lm.invokeTool`):
 *    `list_browser_pages`, `open_browser_page`, `screenshot_page`. `screenshot_page`
 *    returns image bytes as a `LanguageModelDataPart`.
 *
 * Every member is optional except the capability facts, so an adapter against a host
 * that exposes none of them degrades to "no browser capability" instead of failing.
 */

/** A CDP message channel to one native browser tab (proposed `BrowserCDPSession`).
 *
 * The stream is multiplexed at the browser/root level, not page-level: `Page.*` verbs
 * must be routed on an attached page session by carrying its `sessionId` in the
 * envelope; sent to the root session they are rejected (-32601 Method not found). */
export interface BrowserCDPSessionLike {
  /** Send one multiplexed CDP envelope: `{ id, method, params }`, plus `sessionId` when
   * the command is scoped to an attached page/child session (absent = browser/root session). */
  sendMessage(message: unknown): Promise<void>
  /** Messages arriving on this session, including CDP responses correlated by `id`. */
  onDidReceiveMessage?: (listener: (message: unknown) => void) => { dispose(): void }
  close(): Promise<void>
}

/** One native integrated browser tab (proposed `BrowserTab`). */
export interface BrowserTabLike {
  readonly url: string
  readonly title: string
  close(): Promise<void>
  /** Present when the host exposes the per-tab CDP channel; absent otherwise. */
  startCDPSession?(): Promise<BrowserCDPSessionLike | undefined>
}

/** Placement options for `openBrowserTab`. */
export interface BrowserTabShowOptions {
  viewColumn?: number
  /** Do not take focus from the user's editor. */
  preserveFocus?: boolean
  /** Open without activating the tab. */
  background?: boolean
}
/** A CDP mouse button, named as `Input.dispatchMouseEvent` names it. */
export type BrowserMouseButton = "left" | "right" | "middle"

/** A modifier key name accepted by the input operations. */
export type BrowserModifier = "Alt" | "Control" | "Meta" | "Shift"

/** The CDP `modifiers` bitmask each modifier name contributes. */
export const MODIFIER_BITS: Record<BrowserModifier, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }

/** The CDP `buttons` bitmask each mouse button contributes while held. */
export const BUTTON_BITS: Record<BrowserMouseButton, number> = { left: 1, right: 2, middle: 4 }

/** The coordinate space an input coordinate is expressed in.
 *
 * `"css"` is the CSS viewport space every input operation has always consumed, and stays the
 * default so existing calls keep exactly their previous meaning. `"image"` is the pixel space of
 * the image the model was actually given. Moriarty converts between the two internally from a
 * mapping it measured or was configured with; the model never performs the arithmetic. */
export type BrowserCoordinateSpace = "css" | "image"

/** Which source supplied a coordinate mapping. Reported, never assumed. `calibrated` is a mapping
 *  promoted by an explicitly applied, validated `browser.calibrate()` run for that tab. */
export type BrowserCoordinateMappingSource = "css" | "measured_point" | "measured_capture" | "configured_fallback" | "calibrated"

/** What one input coordinate resolved to: the value supplied, the CSS value dispatched to the
 * page, and the source and staleness of the mapping that produced the conversion. */
export interface BrowserCoordinateResolution {
  /** The space the supplied coordinates were expressed in. */
  space: BrowserCoordinateSpace
  /** The coordinates as supplied; absent when the adapter measured the point itself. */
  supplied?: { x: number; y: number }
  /** The CSS viewport coordinates dispatched to the page. */
  css: { x: number; y: number }
  /** Which source supplied the mapping. */
  source: BrowserCoordinateMappingSource
  /** The internal multiplier applied to image pixels: CSS pixels per image pixel. An implementation
   * detail; the conventional factor below is the user-facing semantics. */
  scale?: number
  /** The conventional scaling factor that produced `scale`: image pixels per CSS pixel, where `1`
   * is 100% scaling, `1.25` is 125%, `1.8` is 180% and `2` is 200%. Moriarty divides image
   * coordinates by this factor to obtain CSS coordinates. */
  scaleFactor?: number
  /** The value of `moriarty.browser.coordinateScaleFactor` when the configured fallback supplied
   * the mapping, in the same conventional semantics; absent when a measurement supplied it. */
  configuredScaleFactor?: number
  /** Pixel dimensions of the image space the supplied coordinate refers to. */
  imageWidth?: number
  imageHeight?: number
  /** The capture identity the coordinate was derived from. */
  captureHash?: string
  /** The observation UUID associated with that capture, when one is known. */
  observationId?: string
  /** Whether a supplied observation UUID matched the capture it was associated with. */
  observationMatch?: "matched" | "mismatch" | "unverified"
  /** True when the geometry the coordinate was derived from no longer matches the tab. */
  stale: boolean
  /** What became stale, when something did. */
  staleNote?: string
  /** What may and may not be assumed about this mapping. */
  note: string
}

/** A capture this adapter recorded for one tab, so a later coordinate-based input can be mapped
 * to it, associated with an observation UUID, and checked for stale geometry. */
export interface BrowserCaptureRecord {
  tabId: string
  /** SHA-256 of the captured bytes: the identity a coordinate cites. */
  contentHash: string
  /** The geometry measured at capture time. */
  geometry: BrowserCaptureGeometry
  /** Pixel dimensions of the image as delivered to the model: equal to the capture unless a
   * delivery step rescaled it, and reported rather than assumed when a host says otherwise. */
  deliveredWidth?: number
  deliveredHeight?: number
  /** What the delivery pipeline reported about resizing; never an assumed identity. */
  resize: string
  /** ISO time the capture was recorded. */
  capturedAt: string
  /** Monotonic per-tab capture counter; the newest capture is the one a mapping refers to. */
  sequence: number
}

/** The geometry components a calibration mapping was measured against. Any change invalidates it. */
export interface CalibrationGeometrySignature {
  cssWidth: number
  cssHeight: number
  deliveredWidth?: number
  deliveredHeight?: number
  deviceScaleFactor?: number
  emulated: boolean
  scrollX: number
  scrollY: number
  pageReportedDpr?: number
}

/** A measured image-to-CSS mapping, affine and per axis; never isotropic, never averaged. */
export interface CalibrationMapping {
  /** CSS pixels per image pixel, per axis: css = image * scale + offset. */
  scaleX: number
  scaleY: number
  offsetX: number
  offsetY: number
  /** True when the two axes disagree beyond tolerance; reported, never averaged into one number. */
  anisotropic: boolean
  /** A mapping is validated only when every validation condition holds; unvalidated mappings cannot be applied. */
  validated: boolean
  validationReason?: string
  confidence: "high" | "moderate" | "low"
  confidenceReason: string
  provenance: "measured_geometry" | "measured_telemetry" | "configured_fallback" | "unvalidated"
  geometrySignature: CalibrationGeometrySignature
  validFrom: string
}

/** One accuracy class measurement: measured flag, per-axis residual, sample count and its note. */
export interface CalibrationAccuracyClass {
  measured: boolean
  samples: number
  residualX?: number
  residualY?: number
  hits?: number
  misses?: number
  note?: string
}

/** The compact result one calibration run returns; intermediates never travel in it. */
export interface BrowserCalibrationResult {
  tabId: string
  mode: string
  executed: boolean
  accuracy: {
    cdpInput: CalibrationAccuracyClass
    transform: CalibrationAccuracyClass
    visualTargeting: CalibrationAccuracyClass
  }
  mapping?: CalibrationMapping
  measuredError?: { maxAbsPxX: number; maxAbsPxY: number; rmsPx: number }
  /** Sample count only; per-sample detail stays in retained evidence, never in this result. */
  samples: number
  applied: boolean
  applyNote?: string
  /** The measured factor stated as a proposal in conventional display-scaling semantics; never written. */
  proposedSetting?: { factor: number; semantics: string }
  stale?: boolean
  staleNote?: string
  /** True when calibration detected persistent coordinate divergence and invalidated the tab's
   *  stored mapping instead of compensating for an unstable host input surface. */
  invalidated?: boolean
  /** True when the tab's host input surface must be reopened before its coordinates can be
   *  trusted again; calibration never silently compensates for it. */
  reopenRequired?: boolean
  /** What the divergence was and what invalidation did, when divergence was detected. */
  divergenceNote?: string
  guidance: string
  /** True when this call only dropped the tab's calibration mapping. */
  reset?: boolean
  note?: string
}

/** One bounded visual-targeting request the isolated inference surface receives: only the target
 *  description, its image and the candidate question. No parent conversation context is part of it. */
export interface CalibrationVisualRequest {
  targetDescription: string
  imageData: string
  question: string
}

/** A candidate coordinate the isolated surface returned, in delivered image pixels; null refuses. */
export type CalibrationCandidate = { x: number; y: number } | null
/** Every coordinate an input operation takes is a CSS viewport coordinate, never an image
 * pixel; `BrowserCaptureGeometry` carries the measured mapping between the two. */
export interface BrowserClickOptions {
  /** CSS viewport x; absent when elementId targets the operation instead. */
  x?: number
  y?: number
  /** An inspected element reference (el-N) the operation targets instead of coordinates. */
  elementId?: string
  button?: BrowserMouseButton
  /** 1 (single), 2 (double) or more; each press/release pair carries its own count. */
  clickCount?: number
  modifiers?: readonly BrowserModifier[]
  /** The coordinate space x and y are expressed in; absent means CSS viewport coordinates. */
  coordinateSpace?: BrowserCoordinateSpace
  /** The capture identity the coordinates were derived from, for stale-geometry detection. */
  captureHash?: string
  /** The observation UUID of the screenshot the coordinates were derived from. */
  observationId?: string
  /** Pixel dimensions of the image the model was actually given, when a delivery step rescaled
   * the capture; absent means the delivered image is the captured bytes. */
  deliveredWidth?: number
  deliveredHeight?: number
}

export interface BrowserMoveOptions {
  /** CSS viewport x; absent when elementId targets the operation instead. */
  x?: number
  y?: number
  /** An inspected element reference (el-N) the operation targets instead of coordinates. */
  elementId?: string
  modifiers?: readonly BrowserModifier[]
  /** The coordinate space x and y are expressed in; absent means CSS viewport coordinates. */
  coordinateSpace?: BrowserCoordinateSpace
  captureHash?: string
  observationId?: string
  deliveredWidth?: number
  deliveredHeight?: number
}

export interface BrowserScrollOptions {
  /** Absent means the centre of the CSS layout viewport, measured at scroll time. */
  x?: number
  y?: number
  deltaX?: number
  deltaY?: number
  /** The coordinate space x and y are expressed in; absent means CSS viewport coordinates. */
  coordinateSpace?: BrowserCoordinateSpace
  captureHash?: string
  observationId?: string
  deliveredWidth?: number
  deliveredHeight?: number
}

export interface BrowserDragOptions {
  fromX: number
  fromY: number
  toX: number
  toY: number
  button?: BrowserMouseButton
  modifiers?: readonly BrowserModifier[]
  /** Interpolated pointer moves between the endpoints; bounded, default 5. */
  steps?: number
  /** The coordinate space every drag endpoint is expressed in; absent means CSS viewport coordinates. */
  coordinateSpace?: BrowserCoordinateSpace
  captureHash?: string
  observationId?: string
  deliveredWidth?: number
  deliveredHeight?: number
}

export interface BrowserTypeOptions {
  /** Text inserted into the focused element; never a sequence of key events. */
  text: string
}

export interface BrowserKeyOptions {
  /** One key: a single character or a named key such as Enter, Tab, ArrowDown. */
  key: string
  modifiers?: readonly BrowserModifier[]
  /** Overrides the character text the key would produce; absent means derived. */
  text?: string
}

export interface BrowserViewportOptions {
  width?: number
  height?: number
  deviceScaleFactor?: number
  /** Return to the host-controlled viewport; the other dimensions are then ignored. */
  reset?: boolean
}

/** The viewport as the adapter records and reports it for one tab. */
export interface BrowserViewportState {
  /** True when device metrics emulation is applied to this tab. */
  emulated: boolean
  width?: number
  height?: number
  deviceScaleFactor?: number
  /** Where the numbers came from: the adapter's record, or the host's live metrics. */
  source: string
  /** The CSS viewport the host reports at query time, with its scroll offsets. */
  cssWidth?: number
  cssHeight?: number
  scrollX?: number
  scrollY?: number
  note?: string
}

/** The measured relationship between captured image pixels and CSS viewport coordinates. */
export interface BrowserCaptureGeometry {
  /** Actual pixel dimensions of the captured image, when the bytes decode. */
  imageWidth?: number
  imageHeight?: number
  /** CSS viewport dimensions the page reported at capture time. */
  cssWidth?: number
  cssHeight?: number
  /** Device pixel ratio in effect at capture, when the host reports one. */
  deviceScaleFactor?: number
  /** Scroll offsets of the CSS visual viewport at capture time. */
  scrollX?: number
  scrollY?: number
  /** Image pixels per CSS pixel, per axis. */
  pixelsPerCssX?: number
  pixelsPerCssY?: number
  /** CSS pixels per image pixel, per axis: the conversion an input coordinate consumes. */
  cssPerImageX?: number
  cssPerImageY?: number
  /** Which surface produced each number; never inferred silently. */
  basis: string
  /** What may and may not be assumed about the mapping. */
  note: string
}


/** The bounded geometry one explicitly requested inspection reports for one element. */
export interface BrowserElementGeometry {
  rect: { x: number; y: number; width: number; height: number }
  content: { scrollWidth: number; scrollHeight: number; clientWidth: number; clientHeight: number }
  padding: { top: string; right: string; bottom: string; left: string }
  margin: { top: string; right: string; bottom: string; left: string }
  font: { size: string; weight: string }
  overflow: string
  /** True when an ancestor clips the element at its current position. */
  clipped: boolean
}

/** One bounded structural element an inspection returns, with its Moriarty-issued reference. */
export interface BrowserElement {
  /** The opaque Moriarty-issued reference (el-N), reusable by later browser operations. */
  ref: string
  tag: string
  id?: string
  classes?: string[]
  text?: string
  role?: string
  ariaLabel?: string
  interactive: boolean
  disabled: boolean
  visible: boolean
  /** True when the element's rectangle intersects the current CSS viewport. */
  inViewport: boolean
  depth: number
  inShadow: boolean
  slotted: boolean
  /** Present only when the inspect call explicitly requested geometry. */
  geometry?: BrowserElementGeometry
  /** Present only when the inspect call explicitly requested styles; a bounded subset. */
  styles?: Record<string, string>
}

/** The bounded options one structural inspection takes. */
export interface BrowserInspectOptions {
  /** Case-insensitive substring match against element text. */
  text?: string
  /** A CSS selector matched against each visited element. */
  selector?: string
  interactive?: boolean
  visible?: boolean
  /** Bound on returned elements; default 150, bounded by the adapter. */
  limit?: number
  /** Bound on traversal depth; a targeted search defaults deeper (24), bounded by the adapter.
   *  Depth, the work budget and the returned limit are three separate bounds. */
  depth?: number
  /** Bound on nodes the walker visits: the work budget, independent of depth and of the limit. */
  budget?: number
  /** Explicit geometry option: bounding rectangles, content dimensions, padding, margins, font metrics, clipping. */
  geometry?: boolean
  /** Explicit styles option: a bounded subset of relevant computed styles. */
  styles?: boolean
}

/** The adapter's structural inspection result for one tab. */
export interface BrowserInspectResult {
  tabId: string
  mode: string
  url: string
  title: string
  /** The CSS viewport the page reported at inspection time. */
  viewport: { width?: number; height?: number; devicePixelRatio?: number }
  elements: BrowserElement[]
  matched: number
  /** True when the returned bound stopped the answer before every match was collected; the walk
   *  itself ended only at depth or work budget. */
  truncated: boolean
  /** True when the work budget stopped the walk before the whole document was visited. */
  budgetExhausted?: boolean
  /** Nodes the walk actually visited, so a bounded search is reportable without internals. */
  visited?: number
  /** Named when a selector could not be matched, instead of guessing. */
  selectorError?: string
  note: string
}

/** The bounded options one calibration run takes. Diagnostic, inspect and reset are reads of
 *  Moriarty's own measurement state; `apply` promotes a validated mapping and is a mutation. */
export interface BrowserCalibrationOptions {
  /** Promote the validated mapping of this run to the tab's authoritative coordinate source. */
  apply?: boolean
  /** Read the stored mapping, its geometry signature, validity and age. */
  inspect?: boolean
  /** Drop this tab's calibration mapping. */
  reset?: boolean
  /** Bounded sample count; default 6, bound 12. */
  targets?: number
  /** Request the model-assisted visual targeting class, which runs only on an isolated surface. */
  classC?: boolean
  /** Keep the run's own tab open instead of closing it (calibration tabs are closed by default). */
  keepTab?: boolean
}

/** The bounded options one console observation takes. */
export interface BrowserConsoleOptions {
  /** error, warning, info or all (default all); exceptions always count as errors. */
  level?: string
  /** Bound on returned entries; default 20, bounded by the adapter. */
  limit?: number
}

/** One bounded console observation entry. */
export interface BrowserConsoleEntry {
  /** exception (JavaScript), console (console message) or browser_error (browser-reported). */
  kind: "exception" | "console" | "browser_error"
  level: string
  /** The CDP source name of a Log entry; kept distinct from conversion-detail field names. */
  origin?: string
  text: string
  url?: string
  /** ISO time the entry was captured. */
  at: string
}

/** The adapter's console observation result for one tab. */
export interface BrowserConsoleResult {
  tabId: string
  mode: string
  /** ISO time collection began; earlier messages were never captured and are not claimed. */
  collectingSince: string
  retained: number
  entries: BrowserConsoleEntry[]
  /** True when more matching entries exist than the bound returned. */
  truncated: boolean
  note: string
}

/** One part of a native LM tool result: text, or image bytes with a MIME type. */
export interface LmToolPartLike {
  /** Text of a text part, or base64/bytes of an image part depending on the host shape. */
  value?: unknown
  /** Base64 or raw bytes of an image part on host shapes that carry `data`. */
  data?: unknown
  mimeType?: string
  type?: string
}

/** The result of invoking one native LM tool. */
export interface LmToolResultLike {
  parts?: LmToolPartLike[]
}

/** The host editor surface the adapter is built against. */
export interface NativeBrowserHost {
  /** Product name as the editor reports it ("VS Code", "VSCodium"). */
  readonly product: string
  /** Editor version as the editor reports it. */
  readonly version: string
  /** All browser tabs of this window, including manually opened ones; empty when the proposed API is absent. */
  readonly browserTabs: readonly BrowserTabLike[]
  /** Proposed `window.openBrowserTab`; absent when the proposal is not enabled. */
  openBrowserTab?: (url: string, options?: BrowserTabShowOptions) => Promise<BrowserTabLike>
  onDidOpenBrowserTab?: (listener: (tab: BrowserTabLike) => void) => { dispose(): void }
  onDidCloseBrowserTab?: (listener: (tab: BrowserTabLike) => void) => { dispose(): void }
  onDidChangeBrowserTabState?: (listener: (tab: BrowserTabLike) => void) => { dispose(): void }
  /** Native LM tool ids visible in `vscode.lm.tools` for this window. */
  lmToolIds: readonly string[]
  /** Invoke one native LM tool; absent when the chat/LM feature is not active. */
  invokeLmTool?: (toolId: string, input: Record<string, unknown>) => Promise<LmToolResultLike>
  /** Workbench command fallback; argument contracts are unverified and used only as a last resort. */
  executeCommand?: (command: string, ...args: unknown[]) => Promise<unknown>
}

/** What the adapter can actually do on this host, decided at construction time. */
export interface BrowserCapabilities {
  /** The proposed `browser` API is enabled and exposes tabs. */
  proposedApi: boolean
  /** Native LM tools for browsing are visible. */
  lmTools: boolean
  lmList: boolean
  lmOpen: boolean
  lmScreenshot: boolean
  /** At least one surface can serve each operation. */
  canList: boolean
  canOpen: boolean
  canRefresh: boolean
  canScreenshot: boolean
  canClose: boolean
  /** Mouse and keyboard input over a tab's CDP session; needs a native tab handle. */
  canInput: boolean
  /** Viewport emulation over a tab's CDP session; needs a native tab handle. */
  canViewport: boolean
}


/** The native LM tool ids the adapter knows about. */
export const LM_BROWSER_TOOLS = {
  list: "list_browser_pages",
  open: "open_browser_page",
  screenshot: "screenshot_page"
} as const
/** A browser image captured by the adapter, in the shape the existing image transport carries. */
export interface BrowserImage {
  /** A data URL (`data:<mime>;base64,…`), exactly as the user-attachment path carries images. */
  data: string
  mimeType: string
  /** Raw byte length before base64 encoding. */
  byteLength: number
  /** What was captured and how, in one line for the model and the step summary. */
  description: string
  /** SHA-256 of the captured bytes: the content address a future evidence retention can key on. */
  contentHash: string
  /** Viewport dimensions when the capture reports them; absent otherwise. */
  width?: number
  height?: number
  /** The measured image-pixel to CSS-viewport mapping for this capture, when measurable. */
  geometry?: BrowserCaptureGeometry
  /** Pixel dimensions of the image as delivered to the model, when the delivery pipeline
   * reports a size other than the captured one. */
  deliveredWidth?: number
  deliveredHeight?: number
  /** What the delivery pipeline reported about resizing of the delivered image. */
  deliveredResize?: string
}
/** Extract an image from LM tool result parts, tolerating the host's part shapes.
 * Returns raw bytes and the MIME type, or undefined when no image part is present. */
export const extractLmImage = (result: LmToolResultLike | undefined): { bytes: Buffer; mimeType: string } | undefined => {
  for (const part of result?.parts ?? []) {
    const mime = typeof part.mimeType === "string" ? part.mimeType : typeof part.type === "string" && part.type.startsWith("image/") ? part.type : undefined
    if (!mime || !mime.startsWith("image/")) continue
    const source = part.data ?? part.value
    if (source instanceof Uint8Array) return { bytes: Buffer.from(source), mimeType: mime }
    if (typeof source === "string") {
      // Base64 with or without a data-URL prefix.
      const base64 = source.startsWith("data:") ? source.slice(source.indexOf(";base64,") + 8) : source
      const bytes = Buffer.from(base64, "base64")
      if (bytes.length) return { bytes, mimeType: mime }
    }
  }
  return undefined
}

/** Extract the joined text of LM tool result parts. */
export const lmToolText = (result: LmToolResultLike | undefined): string =>
  (result?.parts ?? [])
    .map((part) => (typeof part.value === "string" ? part.value : ""))
    .filter(Boolean)
    .join("\n")

/** Parse the `Page ID: <uuid>` identity out of an `open_browser_page`/`list_browser_pages` result text. */
export const parsePageId = (text: string): string | undefined =>
  /Page ID:\s*([0-9a-fA-F-]{8,})/.exec(text)?.[1]

/** Parse host-listed page identities out of a `list_browser_pages` text: one entry per listing line.
 * The url on a line is corroboration only; it never establishes identity on its own. */
export const parsePageList = (text: string): Array<{ pageId: string; url?: string }> =>
{
const entries: Array<{ pageId: string; url?: string }> = []
for (const line of text.split("\n"))
{
const match = /Page ID:\s*([0-9a-fA-F-]{8,})\s*(.*)$/.exec(line)
if (!match) continue
const url = /https?:\/\/[^\s)]+/.exec(match[2] ?? "")?.[0]
entries.push({ pageId: match[1], ...(url ? { url } : {}) })
}
return entries
}

/** Pull a CDP response correlated by `id` out of an arriving message. */
export const cdpResponseOf = (message: unknown, id: number): { result?: unknown; error?: unknown } | undefined => {
  if (!message || typeof message !== "object") return undefined
  const record = message as Record<string, unknown>
  return record.id === id ? (record as { result?: unknown; error?: unknown }) : undefined
}

/** The viewport rectangle shapes a `Page.getLayoutMetrics` result carries. */
export interface CdpViewportRect {
  x?: number
  y?: number
  width?: number
  height?: number
  scale?: number
}

/** Read the CSS layout and visual viewport rectangles out of a `Page.getLayoutMetrics` result. */
export const layoutMetricsOf = (result: unknown): { cssLayout?: CdpViewportRect; cssVisual?: CdpViewportRect; layout?: CdpViewportRect; contentWidth?: number; contentHeight?: number } => {
  if (!result || typeof result !== "object") return {}
  const record = result as Record<string, unknown>
  const rect = (value: unknown): CdpViewportRect | undefined => (value && typeof value === "object" ? (value as CdpViewportRect) : undefined)
  const numeric = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
  const cssLayout = rect(record.cssLayoutViewport)
  const cssVisual = rect(record.cssVisualViewport)
  const layout = rect(record.layoutViewport)
  const content = rect(record.contentSize)
  return {
    ...(cssLayout ? { cssLayout } : {}),
    ...(cssVisual ? { cssVisual } : {}),
    ...(layout ? { layout } : {}),
    ...(numeric(content?.width) !== undefined ? { contentWidth: numeric(content?.width) } : {}),
    ...(numeric(content?.height) !== undefined ? { contentHeight: numeric(content?.height) } : {})
  }
}

/** PNG pixel dimensions read from the IHDR chunk, without decoding the image. */
export const pngImageSize = (bytes: Buffer): { width: number; height: number } | undefined => {
  if (bytes.length < 24) return undefined
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return undefined
  if (bytes.subarray(12, 16).toString("latin1") !== "IHDR") return undefined
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  return width > 0 && height > 0 ? { width, height } : undefined
}

/** JPEG pixel dimensions read by walking marker segments to the start-of-frame chunk. */
export const jpegImageSize = (bytes: Buffer): { width: number; height: number } | undefined => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined
    const marker = bytes[offset + 1]
    const length = bytes.readUInt16BE(offset + 2)
    // Standalone segments carry no payload and are skipped on the marker alone.
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { offset += 2; continue }
    if (length < 2) return undefined
    // SOF0..SOF15 except the arithmetic/huffman variants C4, C8 and CC carry the size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = bytes.readUInt16BE(offset + 5)
      const width = bytes.readUInt16BE(offset + 7)
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    offset += 2 + length
  }
  return undefined
}

/** Image dimensions for a captured MIME type, decoded from the bytes themselves. */
export const imageSizeOf = (bytes: Buffer, mimeType: string): { width: number; height: number } | undefined =>
  mimeType === "image/png" ? pngImageSize(bytes) : mimeType === "image/jpeg" ? jpegImageSize(bytes) : undefined
