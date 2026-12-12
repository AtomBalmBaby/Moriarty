/**
 * The public `browser` tool: one hierarchical namespace on Moriarty's existing registry,
 * not five flat tools and not a parallel dispatch mechanism.
 *
 * Conformance to the hierarchical design (feasibility report §8 and the user's steering):
 * - The `browser` namespace is registered on `moriartyHierarchy` with methods `list`,
 *   `open`, `refresh`, `screenshot`, `close` and the discovery methods `query`, `grep`,
 *   `man` — the same conventions the `git` namespace uses.
 * - Calls are parsed with `moriartyHierarchy.parseChain` and dispatched with
 *   `invokeChain`, so future operation chaining (`browser.list().man()`, result
 *   compositions) works without a new mechanism.
 * - Every operation returns a registered result envelope (`resultType` + `result`), and
 *   each result contract is registered with `registerResult`.
 * - Evidence addressing: the screenshot envelope carries the capture's SHA-256
 *   `contentHash` and byte length; the tool loop records the observation UUID beside it,
 *   so a future retention stage can address the image by UUID and content hash without
 *   the bytes ever entering the model's textual context.
 *
 * Authorization: `list` and `screenshot` are reads; `open`, `refresh` and `close` are
 * mutations that go through the host's approval wiring (`options.approve`). Without
 * approval wiring a mutation is refused, never run. No credentials are touched: the
 * adapter operates the user's own authenticated session in place.
 */
import { moriartyHierarchy } from "../hierarchical/registry"
import { registerUniversalParameterVocabulary } from "../hierarchical/vocabulary"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import type { ToolArguments, ToolErrorCode } from "../tools/arguments"
import type { BrowserCoordinateSpace, BrowserImage, BrowserMouseButton, BrowserModifier } from "./types"
import { BrowserArgumentError, BrowserCapabilityError, BrowserNotFoundError, NativeBrowserAdapter, coordinateIdentity, coordinateSpaceOf, type BrowserInputResult } from "./adapter"

const READ_METHODS = new Set(["list", "screenshot", "query", "grep", "man", "viewport"])
const INPUT_METHODS = new Set(["click", "move", "scroll", "drag", "type", "key"])
/** Input operations change application state: they press buttons, type text and scroll.
 * They are mutations, never reads, and go through the host's approval wiring. */

const jsonError = (code: string, message: string, recovery: string, hostCode: ToolErrorCode = "application_failed"): ToolResult => ({
  output: JSON.stringify({ ok: false, error: { code, message, recovery, executed: false } }),
  summary: `browser · ${message}`,
  failed: true,
  // The model reads the precise code in the JSON output; the structured error field
  // carries the host's own code union, mapped here at the boundary.
  error: { code: hostCode, message, executed: false, recovery }
})

const envelope = (result: unknown, resultType: string, summary: string): ToolResult => ({
  output: JSON.stringify({ ok: true, resultType, result }),
  summary
})

const firstText = (args: ToolArguments, names: string[]): string | undefined => {
  for (const name of names) {
    const value = args[name]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

const firstInteger = (args: ToolArguments, name: string): number | undefined => {
  const value = args[name]
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined
}

/** A coordinate: a finite number, or a numeric string coerced; anything else is passed
 * through so the adapter names the exact type it refused instead of the tool guessing. */
const coordinateArg = (args: ToolArguments, name: string): unknown => {
  const value = args[name]
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value)
  return value
}
/** The coordinate space and capture identity of one call, resolved with the adapter's own
 * validators: a wrong space, hash or delivered size is named and refused here rather than
 * repaired into a different coordinate, and the resolved shape is the adapter's contract. */
const coordinateArgs = (operation: string, args: ToolArguments): { coordinateSpace: BrowserCoordinateSpace; captureHash?: string; observationId?: string; deliveredWidth?: number; deliveredHeight?: number } => ({
  coordinateSpace: coordinateSpaceOf(args.coordinateSpace, operation),
  ...coordinateIdentity(args, operation)
})

/** Whether a `viewport` call carries configuration, which makes it a state-changing call. */
const viewportConfigures = (args: ToolArguments): boolean =>
  args.width !== undefined || args.height !== undefined || args.deviceScaleFactor !== undefined || args.reset === true || args.reset === "true"
/** Modifier names behind one call: an array is the contract; a space- or comma-separated
 * string is accepted as a convenience and never re-encoded into a different concept. */
const modifierList = (args: ToolArguments): BrowserModifier[] | undefined => {
  const value = args.modifiers
  if (value === undefined) return undefined
  const entries = Array.isArray(value)
    ? value.map((entry) => String(entry))
    : typeof value === "string"
      ? value.split(/[\s,]+/).filter(Boolean)
      : [String(value)]
  return entries as BrowserModifier[]
}

/** One input call translated from tool arguments into the adapter's validated options.
 * Values are passed through rather than defaulted: a missing or wrong-typed coordinate is
 * refused by the adapter with its exact reason instead of being guessed into a click
 * somewhere unintended. */
const dispatchInput = async (adapter: NativeBrowserAdapter, operation: string, args: ToolArguments): Promise<BrowserInputResult> => {
  const tabId = String(args.tabId ?? "")
  if (operation === "click")
    return adapter.click(tabId, {
      x: coordinateArg(args, "x") as number,
      y: coordinateArg(args, "y") as number,
      button: firstText(args, ["button"]) as BrowserMouseButton | undefined,
      clickCount: coordinateArg(args, "clickCount") as number,
      modifiers: modifierList(args),
      ...coordinateArgs("click", args)
    })
  if (operation === "move")
    return adapter.move(tabId, {
      x: coordinateArg(args, "x") as number,
      y: coordinateArg(args, "y") as number,
      modifiers: modifierList(args),
      ...coordinateArgs("move", args)
    })
  if (operation === "scroll")
    return adapter.scroll(tabId, {
      x: coordinateArg(args, "x") as number,
      y: coordinateArg(args, "y") as number,
      deltaX: coordinateArg(args, "deltaX") as number,
      deltaY: coordinateArg(args, "deltaY") as number,
      ...coordinateArgs("scroll", args)
    })
  if (operation === "drag")
    return adapter.drag(tabId, {
      fromX: coordinateArg(args, "fromX") as number,
      fromY: coordinateArg(args, "fromY") as number,
      toX: coordinateArg(args, "toX") as number,
      toY: coordinateArg(args, "toY") as number,
      button: firstText(args, ["button"]) as BrowserMouseButton | undefined,
      steps: coordinateArg(args, "steps") as number,
      modifiers: modifierList(args),
      ...coordinateArgs("drag", args)
    })
  if (operation === "type") return adapter.type(tabId, { text: String(args.text ?? "") })
  if (operation === "key")
    return adapter.key(tabId, { key: String(args.key ?? ""), modifiers: modifierList(args), text: firstText(args, ["text"]) })
  throw new BrowserCapabilityError(`browser.${operation} is not an input operation; use click, move, scroll, drag, type or key`)
}

const registerBrowserHierarchy = (adapter: NativeBrowserAdapter, approve?: (detail: string) => Promise<boolean>): void => {
  const vocabulary = moriartyHierarchy
  registerUniversalParameterVocabulary(vocabulary)
  vocabulary.registerParameter({ name: "url", type: "string", description: "A URL to open in a native integrated browser tab.", constraints: "An absolute http(s), file or data URL." })
  vocabulary.registerParameter({ name: "tabId", type: "string", description: "A Moriarty-issued browser tab id (bt-n) from browser.list()." })
  vocabulary.registerParameter({ name: "pageId", type: "string", description: "An explicit native LM-tool page id, used only when tab identity cannot be established by handle." })
  vocabulary.registerParameter({ name: "waitMs", type: "integer", description: "Milliseconds to wait after a refresh for the page to settle.", constraints: "A non-negative integer; bounded by the host's own limit." })
  // Every coordinate an input operation takes is a CSS viewport coordinate, never an image
  // pixel. The capture's coordinates mapping is the only sanctioned conversion.
  vocabulary.registerParameter({ name: "x", type: "integer", description: "A CSS viewport x coordinate for a browser input operation.", constraints: "CSS viewport pixels, never image pixels. Convert an image pixel with the capture's cssPerImageX, never assume the two spaces are equal." })
  vocabulary.registerParameter({ name: "y", type: "integer", description: "A CSS viewport y coordinate for a browser input operation.", constraints: "CSS viewport pixels, never image pixels. Convert an image pixel with the capture's cssPerImageY." })
  vocabulary.registerParameter({ name: "fromX", type: "integer", description: "The CSS viewport x coordinate a drag starts at." })
  vocabulary.registerParameter({ name: "fromY", type: "integer", description: "The CSS viewport y coordinate a drag starts at." })
  vocabulary.registerParameter({ name: "toX", type: "integer", description: "The CSS viewport x coordinate a drag ends at." })
  vocabulary.registerParameter({ name: "toY", type: "integer", description: "The CSS viewport y coordinate a drag ends at." })
  vocabulary.registerParameter({ name: "deltaX", type: "integer", description: "Horizontal wheel scroll amount in CSS viewport pixels.", constraints: "Positive scrolls right; a non-zero deltaX or deltaY is required." })
  vocabulary.registerParameter({ name: "deltaY", type: "integer", description: "Vertical wheel scroll amount in CSS viewport pixels.", constraints: "Positive scrolls down." })
  vocabulary.registerParameter({ name: "button", type: "string", description: "The mouse button an input operation presses.", constraints: "left, right or middle; absent means left." })
  vocabulary.registerParameter({ name: "clickCount", type: "integer", description: "How many press/release pairs a click dispatches.", constraints: "1 is a single click, 2 a double click; bounded by the adapter." })
  vocabulary.registerParameter({ name: "modifiers", type: "array", description: "Modifier keys held during an input operation.", constraints: "An array of Alt, Control, Meta or Shift (Ctrl and Cmd spellings are accepted). Never an encoded string." })
  vocabulary.registerParameter({ name: "text", type: "string", description: "Text a browser input operation enters.", constraints: "A non-empty string; bounded by the adapter and refused rather than truncated." })
  vocabulary.registerParameter({ name: "key", type: "string", description: "One key a browser key operation presses.", constraints: "A single character or a named key such as Enter, Tab, Escape, ArrowDown, F5." })
  vocabulary.registerParameter({ name: "width", type: "integer", description: "The emulated viewport width in CSS pixels.", constraints: "A positive integer bounded by the adapter." })
  vocabulary.registerParameter({ name: "height", type: "integer", description: "The emulated viewport height in CSS pixels.", constraints: "A positive integer bounded by the adapter." })
  vocabulary.registerParameter({ name: "reset", type: "boolean", description: "Return the tab to the host-controlled viewport instead of emulating one.", constraints: "True clears the device-metrics override; the other dimensions are then ignored." })
  vocabulary.registerParameter({ name: "steps", type: "integer", description: "Interpolated pointer moves between a drag's endpoints.", constraints: "A positive integer bounded by the adapter; absent means 5." })
  // Coordinate space: Moriarty converts internally, so a model never performs the arithmetic.
  vocabulary.registerParameter({ name: "coordinateSpace", type: "string", description: "The coordinate space x/y, or a drag's endpoints, are expressed in.", constraints: "css (the default: CSS viewport pixels) or image (pixels of the image the model was given). Moriarty converts between them; the model performs no arithmetic." })
  vocabulary.registerParameter({ name: "captureHash", type: "string", description: "The content hash of the browser.screenshot capture a coordinate was derived from.", constraints: "The SHA-256 the screenshot result reports. A mismatch is reported as stale, never silently used." })
  vocabulary.registerParameter({ name: "observationId", type: "string", description: "The recorded observation UUID of the screenshot a coordinate was derived from.", constraints: "Associated with the capture when the host wiring supplies one; reported as unverified otherwise." })
  vocabulary.registerParameter({ name: "deliveredWidth", type: "integer", description: "The width in pixels of the image the model was actually given.", constraints: "A positive integer bounded by the adapter; needed when a delivery step rescaled the capture." })
  vocabulary.registerParameter({ name: "deliveredHeight", type: "integer", description: "The height in pixels of the image the model was actually given.", constraints: "A positive integer bounded by the adapter." })
  vocabulary.registerNamespace({
    name: "browser",
    purpose: "Operate the native integrated browser tabs of the current editor window, including tabs the user opened and authenticated manually.",
    manual: "Use browser.list(), browser.open(), browser.refresh(), browser.screenshot(), browser.close(), browser.click(), browser.move(), browser.scroll(), browser.drag(), browser.type(), browser.key() and browser.viewport(). Call browser.query(), browser.grep() and browser.man() for discovery. Coordinate system: browser.screenshot() hands you an image; send that image's pixel position to an input operation with coordinateSpace image plus the captureHash it reports, and Moriarty converts it to CSS viewport coordinates internally, so you never perform the conversion arithmetic. Omitting coordinateSpace means the coordinates are CSS viewport pixels of the identified tab. When a delivery step rescaled the image, send deliveredWidth/deliveredHeight so the conversion refers to the image you were actually given, not the captured PNG. Every input result reports both the supplied and the resolved coordinates, the mapping source, and whether the mapping is stale. The configured fallback moriarty.browser.coordinateScaleFactor uses conventional display-scaling semantics: image pixels per CSS pixel, where 1 is 100% scaling, 1.25 is 125%, 1.8 is 180% and 2 is 200%, and Moriarty divides image pixels by it to obtain CSS coordinates.",
    methods: [
      { name: "list", purpose: "Discover the native browser tabs of this window, including manually opened ones.", parameters: [], resultType: "browser_tabs", manual: "browser.list() returns Moriarty-issued tab ids stable across navigation and refresh." },
      { name: "open", purpose: "Open a URL in a new native browser tab without replacing an existing one.", parameters: [{ name: "url", optional: false }], resultType: "browser_tab", manual: "browser.open({\"url\":\"https://…\"}) opens a new tab; it never displaces a user-owned tab." },
      { name: "refresh", purpose: "Reload a specifically identified browser tab through its CDP session.", parameters: [{ name: "tabId", optional: false }, { name: "waitMs", optional: true, type: "integer" }], resultType: "browser_refresh", manual: "browser.refresh({\"tabId\":\"bt-1\"}) reloads exactly that tab; the reload command path is unverified and unused." },
      { name: "screenshot", purpose: "Capture the rendered viewport of one specifically identified browser tab as image evidence.", parameters: [{ name: "tabId", optional: false }, { name: "pageId", optional: true }], resultType: "browser_image", manual: "browser.screenshot({\"tabId\":\"bt-1\"}) captures the viewport; the image travels as an image part, never as base64 text." },
      { name: "close", purpose: "Close exactly one identified browser tab.", parameters: [{ name: "tabId", optional: false }], resultType: "browser_close", manual: "browser.close({\"tabId\":\"bt-1\"}) closes the exact tab handle." },
      { name: "click", purpose: "Dispatch single, double or repeated mouse clicks at coordinates of one identified tab.", parameters: [{ name: "tabId", optional: false }, { name: "x", optional: false }, { name: "y", optional: false }, { name: "button", optional: true, type: "string" }, { name: "clickCount", optional: true, type: "integer" }, { name: "modifiers", optional: true, type: "array" }, { name: "coordinateSpace", optional: true, type: "string" }, { name: "captureHash", optional: true, type: "string" }, { name: "observationId", optional: true, type: "string" }, { name: "deliveredWidth", optional: true, type: "integer" }, { name: "deliveredHeight", optional: true, type: "integer" }], resultType: "browser_input", manual: "browser.click({tabId, x, y}) moves the pointer, then dispatches one press/release pair per click; clickCount 2 is a double click. button is left, right or middle. Coordinates: omit coordinateSpace for CSS viewport pixels, or send coordinateSpace image with the pixel position as seen in the delivered screenshot plus captureHash, and Moriarty converts internally, so perform no arithmetic yourself. A press is released even when the sequence fails. This is a mutation and requires approval." },
      { name: "move", purpose: "Move the pointer and hover at coordinates of one identified tab.", parameters: [{ name: "tabId", optional: false }, { name: "x", optional: false }, { name: "y", optional: false }, { name: "modifiers", optional: true, type: "array" }, { name: "coordinateSpace", optional: true, type: "string" }, { name: "captureHash", optional: true, type: "string" }, { name: "observationId", optional: true, type: "string" }, { name: "deliveredWidth", optional: true, type: "integer" }, { name: "deliveredHeight", optional: true, type: "integer" }], resultType: "browser_input", manual: "browser.move({tabId, x, y}) dispatches one mouseMoved and presses no button, so nothing is held. Coordinates follow the click convention: omit coordinateSpace for CSS viewport pixels, or send coordinateSpace image with a screenshot pixel position and Moriarty converts it internally." },
      { name: "scroll", purpose: "Dispatch a wheel scroll over one identified tab.", parameters: [{ name: "tabId", optional: false }, { name: "x", optional: true, type: "integer" }, { name: "y", optional: true, type: "integer" }, { name: "deltaX", optional: true, type: "integer" }, { name: "deltaY", optional: true, type: "integer" }, { name: "coordinateSpace", optional: true, type: "string" }, { name: "captureHash", optional: true, type: "string" }, { name: "observationId", optional: true, type: "string" }, { name: "deliveredWidth", optional: true, type: "integer" }, { name: "deliveredHeight", optional: true, type: "integer" }], resultType: "browser_input", manual: "browser.scroll({tabId, deltaY}) wheels at the centre of the measured CSS layout viewport; give x and y to scroll over a point. scrollPointSource reports whether that point was measured or supplied. The conversion applies to the point, never to the delta: a wheel delta is a CSS viewport amount in either coordinate space." },
      { name: "drag", purpose: "Press at one coordinate, move to another in bounded steps, then release.", parameters: [{ name: "tabId", optional: false }, { name: "fromX", optional: false }, { name: "fromY", optional: false }, { name: "toX", optional: false }, { name: "toY", optional: false }, { name: "button", optional: true, type: "string" }, { name: "steps", optional: true, type: "integer" }, { name: "modifiers", optional: true, type: "array" }, { name: "coordinateSpace", optional: true, type: "string" }, { name: "captureHash", optional: true, type: "string" }, { name: "observationId", optional: true, type: "string" }, { name: "deliveredWidth", optional: true, type: "integer" }, { name: "deliveredHeight", optional: true, type: "integer" }], resultType: "browser_input", manual: "browser.drag({tabId, fromX, fromY, toX, toY}) presses at the start, moves in interpolated steps and releases at the end; the release happens even when the sequence fails, so no button is left held. Both endpoints are in the same coordinate space and are converted internally; the result reports each endpoint's supplied and resolved coordinates." },
      { name: "type", purpose: "Insert text into the focused element of one identified tab.", parameters: [{ name: "tabId", optional: false }, { name: "text", optional: false }], resultType: "browser_input", manual: "browser.type({\"tabId\":\"bt-1\",\"text\":\"Example text\"}) uses Input.insertText: one bounded command that enters the text as entered, never a synthesised key sequence. Text above the bound is refused, not truncated." },
      { name: "key", purpose: "Press one key, or one key with modifier combinations, on one identified tab.", parameters: [{ name: "tabId", optional: false }, { name: "key", optional: false }, { name: "modifiers", optional: true, type: "array" }, { name: "text", optional: true }], resultType: "browser_input", manual: "browser.key({\"tabId\":\"bt-1\",\"key\":\"Enter\"}) dispatches keyDown then keyUp; browser.key({\"tabId\":\"bt-1\",\"key\":\"a\",\"modifiers\":[\"Ctrl\"]}) carries the CDP modifier bitmask and suppresses the character text, so the combination is not typed. text overrides the derived character." },
      { name: "viewport", purpose: "Query, configure or reset device-metrics viewport emulation for one identified tab.", parameters: [{ name: "tabId", optional: false }, { name: "width", optional: true, type: "integer" }, { name: "height", optional: true, type: "integer" }, { name: "deviceScaleFactor", optional: true }, { name: "reset", optional: true, type: "boolean" }], resultType: "browser_viewport", manual: "browser.viewport({\"tabId\":\"bt-1\"}) is a read: it reports the emulated and live CSS viewport. browser.viewport({\"tabId\":\"bt-1\",\"width\":1080,\"height\":1920,\"deviceScaleFactor\":1}) applies Emulation.setDeviceMetricsOverride to that tab only; the visible editor's dimensions are unchanged and no other tab is touched. browser.viewport({\"tabId\":\"bt-1\",\"reset\":true}) clears the override. Configuration and reset are mutations." },
      { name: "query", purpose: "Discover browser contracts.", parameters: [{ name: "pattern", optional: true, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "browser.query()" },
      { name: "grep", purpose: "Search browser contracts.", parameters: [{ name: "pattern", optional: false, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "browser.grep(\"screenshot\")" },
      { name: "man", purpose: "Retrieve a browser contract manual.", parameters: [{ name: "address", optional: true, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_manual", manual: "browser.man() or browser.screenshot.man()" }
    ]
  }, {
    list: async () => ({ ok: true, resultType: "browser_tabs", result: await adapter.list() }),
    open: async (args) => {
      const refusal = await refuseMutation("open", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_tab", result: await adapter.open(String(args.url ?? "")) }
    },
    refresh: async (args) => {
      const refusal = await refuseMutation("refresh", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_refresh", result: await adapter.refresh(String(args.tabId ?? ""), firstInteger(args, "waitMs")) }
    },
    screenshot: async (args) => ({ ok: true, resultType: "browser_image", result: await adapter.screenshot(String(args.tabId ?? ""), { pageId: firstText(args, ["pageId"]) }) }),
    close: async (args) => {
      const refusal = await refuseMutation("close", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_close", result: await adapter.close(String(args.tabId ?? "")) }
    },
    click: async (args) => {
      const refusal = await refuseMutation("click", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_input", result: await dispatchInput(adapter, "click", args) }
    },
    move: async (args) => {
      const refusal = await refuseMutation("move", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_input", result: await dispatchInput(adapter, "move", args) }
    },
    scroll: async (args) => {
      const refusal = await refuseMutation("scroll", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_input", result: await dispatchInput(adapter, "scroll", args) }
    },
    drag: async (args) => {
      const refusal = await refuseMutation("drag", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_input", result: await dispatchInput(adapter, "drag", args) }
    },
    type: async (args) => {
      const refusal = await refuseMutation("type", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_input", result: await dispatchInput(adapter, "type", args) }
    },
    key: async (args) => {
      const refusal = await refuseMutation("key", args, approve)
      if (refusal) return refusal
      return { ok: true, resultType: "browser_input", result: await dispatchInput(adapter, "key", args) }
    },
    viewport: async (args) => {
      if (viewportConfigures(args)) {
        const refusal = await refuseMutation("viewport", args, approve)
        if (refusal) return refusal
      }
      const state = await adapter.viewport(String(args.tabId ?? ""), {
        width: coordinateArg(args, "width") as number,
        height: coordinateArg(args, "height") as number,
        deviceScaleFactor: coordinateArg(args, "deviceScaleFactor") as number,
        reset: args.reset === true || args.reset === "true"
      })
      return { ok: true, resultType: "browser_viewport", result: state }
    },
    query: async (args) => moriartyHierarchy.query("browser", typeof args.pattern === "string" ? args.pattern : undefined),
    grep: async (args) => moriartyHierarchy.grep("browser", typeof args.pattern === "string" ? args.pattern : ""),
    man: async (args) => moriartyHierarchy.man(typeof args.address === "string" ? args.address : "browser")
  })
  vocabulary.registerResult({ type: "browser_tabs", fields: ["tabs"], operations: ["query", "grep", "man"], manual: "The window's browser tabs with Moriarty-issued ids." })
  vocabulary.registerResult({ type: "browser_tab", fields: ["id", "url", "title", "mode"], operations: ["query", "grep", "man"], manual: "One opened browser tab." })
  vocabulary.registerResult({ type: "browser_refresh", fields: ["id", "url", "mode", "settledMs", "responded"], operations: ["query", "grep", "man"], manual: "One reloaded browser tab." })
  vocabulary.registerResult({ type: "browser_image", fields: ["contentHash", "byteLength", "mimeType", "mode", "tabId", "url", "coordinates", "imageSpace", "captureHash"], operations: ["query", "grep", "man"], manual: "One captured viewport image, addressed by content hash; the bytes travel as an image part. coordinates carries the measured pixel-to-CSS mapping, imageSpace the pixel dimensions of the image the model was given, and coordinates.pixelsPerCssX is the conventional scaling factor in image pixels per CSS pixel (1 is 100%, 2 is 200%), captureHash the identity an input coordinate cites: send that image's pixel position with coordinateSpace image and this hash, and Moriarty converts it internally." })
  vocabulary.registerResult({ type: "browser_input", fields: ["tabId", "mode", "events", "coordinates", "dragStart", "dragStartCoordinates", "scrollPointSource"], operations: ["query", "grep", "man"], manual: "One dispatched browser input sequence: the CDP events sent in order and coordinates, which reports the supplied space and values, the resolved CSS viewport values dispatched, the mapping source (css, measured_point, measured_capture or configured_fallback), scaleFactor the conventional image-pixels-per-CSS-pixel factor that produced the conversion and any stale geometry." })
  vocabulary.registerResult({ type: "browser_viewport", fields: ["tabId", "emulated", "mode"], operations: ["query", "grep", "man"], manual: "One tab's viewport state: emulated dimensions and device scale factor when emulation is applied, and the live CSS viewport the host reports." })
  vocabulary.registerResult({ type: "browser_close", fields: ["id", "closed", "mode"], operations: ["query", "grep", "man"], manual: "One closed browser tab." })
}

const refuseMutation = async (_method: string, _args: ToolArguments, approve?: (detail: string) => Promise<boolean>): Promise<{ ok: false; error: { code: string; message: string; recovery: string } } | undefined> => {
  if (approve) return undefined
  return {
    ok: false,
    error: {
      code: "APPROVAL_REQUIRED",
      message: `browser.${_method} is a mutation and this host has no approval wiring for it`,
      recovery: "Browser mutations require the host's approval wiring; reads need none."
    }
  }
}

const imageResult = (captured: { image: BrowserImage; mode: string; tabId: string; url: string }, summary: string): ToolResult => ({
  output: JSON.stringify({
    ok: true,
    resultType: "browser_image",
    result: {
      contentHash: captured.image.contentHash,
      byteLength: captured.image.byteLength,
      mimeType: captured.image.mimeType,
      mode: captured.mode,
      tabId: captured.tabId,
      url: captured.url,
      // The measured image-pixel to CSS-viewport mapping. Without it the model cannot know
      // where in the image to click, and must never assume the two spaces are identical.
      coordinates: captured.image.geometry ?? null,
      coordinateNote: captured.image.geometry?.note ?? "This capture reports no measured pixel-to-CSS mapping; derive no click coordinate from its pixels.",
      // The image space the model was actually given, and the identity an input coordinate cites.
      imageSpace: {
        width: captured.image.deliveredWidth ?? captured.image.geometry?.imageWidth ?? null,
        height: captured.image.deliveredHeight ?? captured.image.geometry?.imageHeight ?? null,
        basis: captured.image.deliveredResize ?? "the delivered size is unmeasured; no resize is assumed"
      },
      captureHash: captured.image.contentHash,
      // The model sends image pixels; Moriarty does the conversion. No arithmetic is delegated.
      howToTarget: "Send the pixel position you see in this image with coordinateSpace image and captureHash set to this result's captureHash. Moriarty resolves it to CSS viewport coordinates internally by dividing the image pixels by the scaling factor. Do not compute the conversion yourself, and never assume image pixels equal input coordinates.",
      note: "The image was captured and travels as an image part beside this result, never as base64 text. Input coordinates default to CSS viewport pixels; a screenshot pixel position is sent with coordinateSpace image and converted internally from the mapping of this capture."
    }
  }),
  summary,
  images: [{
    data: captured.image.data,
    mimeType: captured.image.mimeType,
    byteLength: captured.image.byteLength,
    description: captured.image.description
  }]
})

export const browserTool = (adapter: NativeBrowserAdapter, options: { approve?: (detail: string) => Promise<boolean> } = {}): Tool => {
  registerBrowserHierarchy(adapter, options.approve)

  const failureOf = (error: unknown): ToolResult =>
    error instanceof BrowserNotFoundError
      ? jsonError("TAB_NOT_FOUND", error.message, "Call browser.list() to see the current tab ids.", "missing_target")
      : error instanceof BrowserArgumentError
        ? jsonError("INVALID_ARGUMENT", error.message, "Read browser.man() for the argument contract of this operation; coordinates are CSS viewport pixels, never image pixels.", "malformed_arguments")
        : error instanceof BrowserCapabilityError
          ? jsonError("CAPABILITY_UNAVAILABLE", error.message, "Check browser.man() and the capabilities reported by browser.list(); this host may not expose the needed surface.")
          : jsonError("BROWSER_OPERATION_FAILED", error instanceof Error ? error.message : String(error), "Retry, or inspect the tab with browser.list().")

  const run = async (raw: ToolArguments, _context?: ToolContext): Promise<ToolResult> => {
    const expression = firstText(raw, ["expression", "call", "invocation"])
    if (expression) {
      const chain = moriartyHierarchy.parseChain(expression)
      if (!chain) return jsonError("INVALID_INVOCATION", "Invalid hierarchical invocation", "Use a registered dotted call such as browser.list() or browser.screenshot({\"tabId\":\"bt-1\"}).", "malformed_arguments")
      try {
        const result = await moriartyHierarchy.invokeChain(chain) as { ok?: boolean; resultType?: string; error?: { code?: string; message?: string }; result?: unknown }
        if (result?.ok === false) return jsonError(result.error?.code ?? "INVALID_INVOCATION", result.error?.message ?? "Hierarchical invocation failed", "Use browser.query() or browser.man() to inspect available contracts.")
        if (result && typeof result === "object" && result.resultType === "browser_image" && "image" in (result.result as object))
          return imageResult(result.result as { image: BrowserImage; mode: string; tabId: string; url: string }, `browser · screenshot ${result.result && (result.result as { tabId?: string }).tabId}`)
        return envelope(result?.result ?? result, result?.resultType ?? "browser_result", "browser · hierarchical invocation")
      } catch (error) {
        return failureOf(error)
      }
    }

    const operation = firstText(raw, ["operation"])
    if (!operation) return jsonError("MISSING_ARGUMENT", "browser needs an operation or hierarchical invocation", "Use browser.list(), browser.open({\"url\":…}), browser.refresh({\"tabId\":…}), browser.screenshot({\"tabId\":…}), or browser.close({\"tabId\":…}).", "missing_argument")

    try {
      if (operation === "list") {
        const result = await adapter.list()
        return envelope(result, "browser_tabs", `browser · listed ${result.tabs.length} tab${result.tabs.length === 1 ? "" : "s"}`)
      }
      if (operation === "open") {
        const url = firstText(raw, ["url"])
        if (!url) return jsonError("MISSING_ARGUMENT", "browser.open needs a url", "Send url as an absolute URL, e.g. {\"url\":\"https://example.test\"}.", "missing_argument")
        const refusal = await refuseMutation("open", raw, options.approve)
        if (refusal) return jsonError(refusal.error.code, refusal.error.message, "Browser mutations require the host's approval wiring.", "permission_denied")
        const result = await adapter.open(url)
        return envelope(result, "browser_tab", `browser · opened ${result.id} (${result.url})`)
      }
      if (operation === "refresh") {
        const tabId = firstText(raw, ["tabId"])
        if (!tabId) return jsonError("MISSING_ARGUMENT", "browser.refresh needs a tabId", "Send tabId as a Moriarty-issued id from browser.list().", "missing_argument")
        const refusal = await refuseMutation("refresh", raw, options.approve)
        if (refusal) return jsonError(refusal.error.code, refusal.error.message, "Browser mutations require the host's approval wiring.", "permission_denied")
        const result = await adapter.refresh(tabId, firstInteger(raw, "waitMs"))
        return envelope(result, "browser_refresh", `browser · refreshed ${result.id}`)
      }
      if (operation === "screenshot") {
        const tabId = firstText(raw, ["tabId"])
        if (!tabId) return jsonError("MISSING_ARGUMENT", "browser.screenshot needs a tabId", "Send tabId as a Moriarty-issued id from browser.list().")
        const captured = await adapter.screenshot(tabId, { pageId: firstText(raw, ["pageId"]) })
        return imageResult(captured, `browser · screenshot ${captured.tabId} · ${captured.image.mimeType} · ${captured.image.byteLength} bytes`)
      }
      if (operation === "close") {
        const tabId = firstText(raw, ["tabId"])
        if (!tabId) return jsonError("MISSING_ARGUMENT", "browser.close needs a tabId", "Send tabId as a Moriarty-issued id from browser.list().", "missing_argument")
        const refusal = await refuseMutation("close", raw, options.approve)
        if (refusal) return jsonError(refusal.error.code, refusal.error.message, "Browser mutations require the host's approval wiring.", "permission_denied")
        const result = await adapter.close(tabId)
        return envelope(result, "browser_close", `browser · closed ${result.id}`)
      }
      if (INPUT_METHODS.has(operation)) {
        const tabId = firstText(raw, ["tabId"])
        if (!tabId) return jsonError("MISSING_ARGUMENT", `browser.${operation} needs a tabId`, "Send tabId as a Moriarty-issued id from browser.list().", "missing_argument")
        const refusal = await refuseMutation(operation, raw, options.approve)
        if (refusal) return jsonError(refusal.error.code, refusal.error.message, "Browser input changes application state and requires the host's approval wiring.", "permission_denied")
        const result = await dispatchInput(adapter, operation, raw)
        return envelope(result, "browser_input", `browser · ${operation} ${result.tabId} · ${result.events.join(", ")}`)
      }
      if (operation === "viewport") {
        const tabId = firstText(raw, ["tabId"])
        if (!tabId) return jsonError("MISSING_ARGUMENT", "browser.viewport needs a tabId", "Send tabId as a Moriarty-issued id from browser.list().", "missing_argument")
        const configuring = viewportConfigures(raw)
        if (configuring) {
          const refusal = await refuseMutation("viewport", raw, options.approve)
          if (refusal) return jsonError(refusal.error.code, refusal.error.message, "Viewport emulation changes the tab's rendering and requires the host's approval wiring.", "permission_denied")
        }
        const result = await adapter.viewport(tabId, {
          width: coordinateArg(raw, "width") as number,
          height: coordinateArg(raw, "height") as number,
          deviceScaleFactor: coordinateArg(raw, "deviceScaleFactor") as number,
          reset: raw.reset === true || raw.reset === ""
        })
        return envelope(result, "browser_viewport", `browser · viewport ${result.tabId} · ${result.emulated ? `${result.width}x${result.height}` : "host-controlled"}`)
      }
      if (operation === "query" || operation === "grep" || operation === "man") {
        const result = operation === "query" ? moriartyHierarchy.query("browser", firstText(raw, ["pattern"]))
          : operation === "grep" ? moriartyHierarchy.grep("browser", firstText(raw, ["pattern"]) ?? "")
            : moriartyHierarchy.man(firstText(raw, ["address"]) ?? "browser")
        return envelope(result.result, "hierarchical_discovery", `browser · ${operation}`)
      }
      return jsonError("UNKNOWN_METHOD", `Unknown browser operation ${operation}`, "Use browser.list(), browser.open(), browser.refresh(), browser.screenshot(), browser.close(), browser.click(), browser.move(), browser.scroll(), browser.drag(), browser.type(), browser.key(), browser.viewport(), browser.query(), browser.grep() or browser.man().", "malformed_arguments")
    } catch (error) {
      return failureOf(error)
    }
  }

  return {
    name: "browser",
    description: "Operate the native integrated browser tabs of this editor window: discover tabs the user opened and authenticated, open, refresh, screenshot and close specifically identified tabs, and dispatch mouse, keyboard, scroll, drag, text and viewport control to them. Use browser.list(), browser.open({url}), browser.refresh({tabId}), browser.screenshot({tabId}), browser.click({tabId, x, y}), browser.type({tabId, text}), browser.viewport({tabId}) or dotted hierarchical expressions.",
    guidance: "Use browser.list() first to discover tab ids. Screenshots return image evidence as an image part with a content hash and a measured coordinates mapping, never as base64 text. To target something you see, send that image's pixel position with coordinateSpace image and the captureHash from the screenshot result: Moriarty converts image pixels to CSS viewport coordinates internally, so perform no coordinate arithmetic yourself. Omitting coordinateSpace means CSS viewport pixels. Input operations (click, move, scroll, drag, type, key) and viewport configuration are mutations and require approval; list, screenshot and a viewport query are reads.",
    parameters: [
      { name: "operation", description: "One of list, open, refresh, screenshot, close, click, move, scroll, drag, type, key, viewport, query, grep, man.", type: "string", optional: true },
      { name: "url", description: "The URL browser.open opens in a new native tab.", type: "string", optional: true },
      { name: "tabId", description: "A Moriarty-issued tab id from browser.list().", type: "string", optional: true },
      { name: "pageId", description: "An explicit native LM-tool page id for screenshot when handle identity is unavailable.", type: "string", optional: true },
      { name: "waitMs", description: "Milliseconds to wait after refresh for the page to settle.", type: "integer", optional: true },
      { name: "x", description: "CSS viewport x coordinate for click or move; never an image pixel.", type: "integer", optional: true },
      { name: "y", description: "CSS viewport y coordinate for click or move; never an image pixel.", type: "integer", optional: true },
      { name: "fromX", description: "CSS viewport x coordinate a drag starts at.", type: "integer", optional: true },
      { name: "fromY", description: "CSS viewport y coordinate a drag starts at.", type: "integer", optional: true },
      { name: "toX", description: "CSS viewport x coordinate a drag ends at.", type: "integer", optional: true },
      { name: "toY", description: "CSS viewport y coordinate a drag ends at.", type: "integer", optional: true },
      { name: "deltaX", description: "Horizontal wheel scroll amount in CSS viewport pixels.", type: "integer", optional: true },
      { name: "deltaY", description: "Vertical wheel scroll amount in CSS viewport pixels.", type: "integer", optional: true },
      { name: "button", description: "Mouse button for click or drag: left, right or middle.", type: "string", optional: true },
      { name: "clickCount", description: "Press/release pairs for click: 1 single, 2 double.", type: "integer", optional: true },
      { name: "modifiers", description: "Modifier keys held during an input operation, for example [\"Ctrl\"].", type: "array", optional: true },
      { name: "text", description: "Text browser.type inserts, or the character browser.key produces.", type: "string", optional: true },
      { name: "key", description: "One key for browser.key: a character or a named key such as Enter.", type: "string", optional: true },
      { name: "width", description: "Emulated viewport width in CSS pixels.", type: "integer", optional: true },
      { name: "height", description: "Emulated viewport height in CSS pixels.", type: "integer", optional: true },
      { name: "deviceScaleFactor", description: "Device pixel ratio a viewport emulation applies; fractional values such as 1.5 are accepted.", type: "integer", optional: true },
      { name: "reset", description: "Return the tab to the host-controlled viewport.", type: "boolean", optional: true },
      { name: "steps", description: "Interpolated pointer moves between a drag's endpoints.", type: "integer", optional: true },
      { name: "coordinateSpace", description: "The coordinate space x/y or a drag's endpoints are expressed in: css (default) or image for screenshot pixels. Moriarty converts internally.", type: "string", optional: true },
      { name: "captureHash", description: "The content hash of the browser.screenshot capture the coordinates were derived from.", type: "string", optional: true },
      { name: "observationId", description: "The recorded observation UUID of the screenshot the coordinates were derived from.", type: "string", optional: true },
      { name: "deliveredWidth", description: "The width in pixels of the image the model was actually given.", type: "integer", optional: true },
      { name: "deliveredHeight", description: "The height in pixels of the image the model was actually given.", type: "integer", optional: true },
      { name: "expression", description: "A safe dotted hierarchical invocation, for example browser.list() or browser.screenshot({\"tabId\":\"bt-1\"}).", type: "string", optional: true }
    ],
    schema: {
      type: "object",
      properties: {
        operation: { type: "string", description: "list | open | refresh | screenshot | close | click | move | scroll | drag | type | key | viewport | query | grep | man" },
        url: { type: "string", description: "Absolute URL for browser.open." },
        tabId: { type: "string", description: "Moriarty-issued browser tab id from browser.list()." },
        pageId: { type: "string", description: "Explicit LM-tool page id for screenshot." },
        waitMs: { type: "integer", description: "Settle wait after refresh, in milliseconds." },
        x: { type: "number", description: "CSS viewport x coordinate for an input operation." },
        y: { type: "number", description: "CSS viewport y coordinate for an input operation." },
        fromX: { type: "number", description: "Drag start x, CSS viewport coordinates." },
        fromY: { type: "number", description: "Drag start y, CSS viewport coordinates." },
        toX: { type: "number", description: "Drag end x, CSS viewport coordinates." },
        toY: { type: "number", description: "Drag end y, CSS viewport coordinates." },
        deltaX: { type: "number", description: "Horizontal wheel scroll amount." },
        deltaY: { type: "number", description: "Vertical wheel scroll amount." },
        button: { type: "string", description: "left | right | middle." },
        clickCount: { type: "integer", description: "Press/release pairs for a click." },
        modifiers: { type: "array", items: { type: "string" }, description: "Alt, Control, Meta or Shift." },
        text: { type: "string", description: "Text for browser.type, or the character for browser.key." },
        key: { type: "string", description: "One key for browser.key." },
        width: { type: "integer", description: "Emulated viewport width." },
        height: { type: "integer", description: "Emulated viewport height." },
        deviceScaleFactor: { type: "number", description: "Device pixel ratio for viewport emulation." },
        reset: { type: "boolean", description: "Return to the host-controlled viewport." },
        steps: { type: "integer", description: "Interpolated drag moves." },
        coordinateSpace: { type: "string", description: "css (default, CSS viewport pixels) or image (pixels of the delivered image)." },
        captureHash: { type: "string", description: "Content hash of the screenshot capture a coordinate came from." },
        observationId: { type: "string", description: "Recorded observation UUID of the screenshot a coordinate came from." },
        deliveredWidth: { type: "integer", description: "Width in pixels of the image actually delivered to the model." },
        deliveredHeight: { type: "integer", description: "Height in pixels of the image actually delivered to the model." },
        expression: { type: "string", description: "A registered dotted invocation expression." }
      }
    },
    readOnly: false,
    readOnlyFor: (args) => {
      const operation = typeof args.operation === "string" ? args.operation : undefined
      // A viewport query reads; configuring or resetting emulation changes the tab.
      if (operation === "viewport") return !viewportConfigures(args)
      return operation !== undefined ? READ_METHODS.has(operation) : false
    },
    ownContract: true,
    run
  }
}