/**
 * The public `browser` tool: one hierarchical namespace on Moriarty's existing registry,
 * not five flat tools and not a parallel dispatch mechanism.
 *
 * Conformance to the hierarchical design (feasibility report §8 and the user's steering):
 * - The `browser` namespace is registered on `moriartyHierarchy` with methods `list`,
 *   `open`, `refresh`, `screenshot`, `close`, `click`, `move`, `scroll`, `drag`, `type`,
 *   `key`, `viewport`, `inspect`, `console` and `man` — the same conventions the `git`
 *   namespace uses.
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
 * Authorization: `list`, `screenshot`, `inspect`, `console`, a viewport query and
 * `diagnostics` are reads; `open`, `refresh`, `close`, the input operations and viewport
 * configuration are mutations that go through the host's approval wiring (`options.approve`).
 * Without approval wiring a mutation is refused, never run. No credentials are touched: the
 * adapter operates the user's own authenticated session in place.
 *
 * Model-facing contract: ordinary results carry no conversion mathematics, no DPR or
 * scaling-factor explanations, no resolved internal mouse coordinates and no DOM dumps.
 * Inspection returns bounded structural elements with opaque references; console
 * information is retrieved only through the explicit console method. Complete diagnostic
 * evidence stays retained and is served only by `browser.diagnostics()`.
 */
import { moriartyHierarchy, type MoriartyHierarchyRegistry, type MoriartyNamespaceContract } from "../hierarchical/registry"
import { hierarchicalToolActivity } from "../../common/tool-activity"
import { registerUniversalParameterVocabulary } from "../hierarchical/vocabulary"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import type { ToolArguments, ToolErrorCode } from "../tools/arguments"
import type { BrowserCoordinateSpace, BrowserImage, BrowserMouseButton, BrowserModifier } from "./types"
import { BrowserArgumentError, BrowserCapabilityError, BrowserNotFoundError, NativeBrowserAdapter, coordinateIdentity, coordinateSpaceOf, type BrowserInputResult } from "./adapter"
import { modelFacingCalibrate, modelFacingConsole, modelFacingInspect, modelFacingInput, modelFacingScreenshot, redactImplementationDetails, STALE_TARGETING_RECOVERY, UNRESOLVABLE_MAPPING_RECOVERY } from "./exposure"

const READ_METHODS = new Set(["list", "screenshot", "query", "grep", "man", "viewport", "diagnostics", "inspect", "console"])
const INPUT_METHODS = new Set(["click", "move", "scroll", "drag", "type", "key"])
/** Input operations change application state: they press buttons, type text and scroll.
 * They are mutations, never reads, and go through the host's approval wiring. */

const jsonError = (code: string, message: string, recovery: string, hostCode: ToolErrorCode = "application_failed", expression?: string): ToolResult => ({
  output: JSON.stringify({ ok: false, error: { code, message, recovery, executed: false } }),
  summary: expression ? `${hierarchicalToolActivity("browser", expression)} · ${code} · ${message}` : `browser · ${message}`,
  failed: true,
  // The model reads the precise code in the JSON output; the structured error field
  // carries the host's own code union, mapped here at the boundary.
  error: { code: hostCode, message, executed: false, recovery }
})

const envelope = (result: unknown, resultType: string, summary: string): ToolResult => ({
  output: JSON.stringify({ ok: true, resultType, result }),
  summary
})

/** The model-facing envelope for one input operation: what happened on the identified tab,
 *  without the scaling factor, the resolved CSS coordinates or the mapping that produced them.
 *  The complete metadata stays retained on the adapter and is served by browser.diagnostics(). */
const inputEnvelope = (result: BrowserInputResult, summary: string): ToolResult =>
  envelope(
    modelFacingInput({
      tabId: result.tabId,
      mode: result.mode,
      events: result.events,
      ...(result.button !== undefined ? { button: result.button } : {}),
      ...(result.clickCount !== undefined ? { clickCount: result.clickCount } : {}),
      ...(result.modifiers !== undefined ? { modifiers: result.modifiers } : {}),
      ...(result.deltaX !== undefined ? { deltaX: result.deltaX } : {}),
      ...(result.deltaY !== undefined ? { deltaY: result.deltaY } : {}),
      ...(result.characters !== undefined ? { characters: result.characters } : {}),
      ...(result.key !== undefined ? { key: result.key } : {}),
      stale: result.coordinates?.stale === true || result.dragStartCoordinates?.stale === true
    }),
    "browser_input",
    summary
  )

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

/** One inspect call translated from tool arguments into validated adapter options.
 * Values are passed through rather than defaulted: filters bound the result, and geometry
 * and styles appear only when explicitly requested. */
const inspectArgs = (args: ToolArguments): { text?: string; selector?: string; interactive?: boolean; visible?: boolean; limit?: number; depth?: number; geometry?: boolean; styles?: boolean } => ({
  text: firstText(args, ["text"]),
  selector: firstText(args, ["selector"]),
  interactive: args.interactive === true || args.interactive === "true",
  visible: args.visible === true || args.visible === "true",
  limit: firstInteger(args, "limit"),
  depth: firstInteger(args, "depth"),
  geometry: args.geometry === true || args.geometry === "true",
  styles: args.styles === true || args.styles === "true"
})

/** One console call translated from tool arguments into validated adapter options. */
const consoleArgs = (args: ToolArguments): { level?: string; limit?: number } => ({
  level: firstText(args, ["level"]),
  limit: firstInteger(args, "limit")
})
/** One calibrate call translated from tool arguments into validated adapter options. apply is a
 *  mutation; diagnostic, inspect and reset are reads of Moriarty's own measurement state. */
const calibrateArgs = (args: ToolArguments): { apply?: boolean; inspect?: boolean; reset?: boolean; targets?: number; classC?: boolean; keepTab?: boolean } => ({
  apply: args.apply === true || args.apply === "true",
  inspect: args.inspect === true || args.inspect === "true",
  reset: args.reset === true || args.reset === "true",
  targets: firstInteger(args, "targets"),
  classC: args.classC === true || args.classC === "true",
  keepTab: args.keepTab === true || args.keepTab === "true"
})

/** One input call translated from tool arguments into the adapter's validated options.
 * Values are passed through rather than defaulted: a missing or wrong-typed coordinate is
 * refused by the adapter with its exact reason instead of being guessed into a click
 * somewhere unintended. An elementId targets the operation instead of coordinates. */
const dispatchInput = async (adapter: NativeBrowserAdapter, operation: string, args: ToolArguments): Promise<BrowserInputResult> => {
  const tabId = String(args.tabId ?? "")
  if (operation === "click")
    return adapter.click(tabId, {
      x: coordinateArg(args, "x") as number,
      y: coordinateArg(args, "y") as number,
      elementId: firstText(args, ["elementId"]),
      button: firstText(args, ["button"]) as BrowserMouseButton | undefined,
      clickCount: coordinateArg(args, "clickCount") as number,
      modifiers: modifierList(args),
      ...coordinateArgs("click", args)
    })
  if (operation === "move")
    return adapter.move(tabId, {
      x: coordinateArg(args, "x") as number,
      y: coordinateArg(args, "y") as number,
      elementId: firstText(args, ["elementId"]),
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

/**
 * The browser namespace contract: its declaration. One contract is read by both the
 * declaration-only path and the implementation binding, so no second description of
 * the capability exists and existing consumers read the same inventory.
 */
export const browserNamespaceContract = (): MoriartyNamespaceContract => ({
    name: "browser",
    purpose: "Operate the native integrated browser tabs of the current editor window, including tabs the user opened and authenticated manually.",
    manual: "Use browser.list(), browser.open(), browser.refresh(), browser.screenshot(), browser.close(), browser.click(), browser.move(), browser.scroll(), browser.drag(), browser.type(), browser.key(), browser.viewport(), browser.inspect(), browser.console(), browser.diagnostics(), browser.calibrate() and the discovery methods query, grep and man. Ordinary workflow: inspect or observe the page, identify an element or visual location, interact, observe the result. Targeting: reference an inspected element by its el-N ref in browser.click or browser.move, or send a screenshot's pixel position as x and y with coordinateSpace image; Moriarty converts it internally and resolves the point itself. Conversion mathematics is not taught here; browser.diagnostics() reports retained mappings only when asked explicitly. When targeting is suspect, browser.calibrate(\"bt-1\") measures dispatch fidelity and the image-to-CSS transformation and reports validation, confidence and guidance; applying a validated mapping requires approval and never writes the coordinate-scale setting.",
    methods: [
      { name: "list", purpose: "Discover the native browser tabs of this window, including manually opened ones.", parameters: [], resultType: "browser_tabs", manual: "browser.list() returns Moriarty-issued tab ids stable across navigation and refresh." },
      { name: "open", purpose: "Open a URL in a new native browser tab without replacing an existing one.", parameters: [{ name: "url", optional: false, positional: true }], resultType: "browser_tab", manual: "browser.open(\"https://…\") opens a new tab; it never displaces a user-owned tab." },
      { name: "refresh", purpose: "Reload a specifically identified browser tab through its CDP session.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "waitMs", optional: true, type: "integer" }], resultType: "browser_refresh", manual: "browser.refresh(\"bt-1\") reloads exactly that tab; the reload command path is unverified and unused." },
      { name: "screenshot", purpose: "Capture the rendered viewport of one specifically identified browser tab as image evidence.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "pageId", optional: true }], resultType: "browser_image", manual: "browser.screenshot(\"bt-1\") captures the viewport; the image travels as an image part, never as base64 text. Target what you see by sending that image's pixel position with coordinateSpace image; Moriarty converts internally." },
      { name: "close", purpose: "Close exactly one identified browser tab.", parameters: [{ name: "tabId", optional: false, positional: true }], resultType: "browser_close", manual: "browser.close(\"bt-1\") closes the exact tab handle." },
      { name: "click", purpose: "Dispatch single, double or repeated mouse clicks at coordinates, or at an inspected element, of one identified tab.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "x", optional: true, type: "integer", positional: true }, { name: "y", optional: true, type: "integer", positional: true }, { name: "elementId", optional: true, type: "string" }, { name: "button", optional: true, type: "string" }, { name: "clickCount", optional: true, type: "integer" }, { name: "modifiers", optional: true, type: "array" }, { name: "coordinateSpace", optional: true, type: "string" }, { name: "captureHash", optional: true, type: "string" }, { name: "observationId", optional: true, type: "string" }, { name: "deliveredWidth", optional: true, type: "integer" }, { name: "deliveredHeight", optional: true, type: "integer" }], resultType: "browser_input", manual: "browser.click(\"bt-1\", x, y) moves the pointer, then dispatches one press/release pair per click; clickCount=2 is a double click. browser.click(\"bt-1\", elementId=\"el-17\") targets an inspected element: Moriarty validates availability, visibility and enabled state, scrolls into view explicitly when needed, selects a valid exposed point with hit-testing, and dispatches through the same native input sequence. button is left, right or middle. To click what you see in a screenshot, send the image's pixel position with coordinateSpace image and Moriarty converts internally. A press is released even when the sequence fails. This is a mutation and requires approval." },
      { name: "move", purpose: "Move the pointer and hover at coordinates, or at an inspected element, of one identified tab.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "x", optional: true, type: "integer", positional: true }, { name: "y", optional: true, type: "integer", positional: true }, { name: "elementId", optional: true, type: "string" }, { name: "modifiers", optional: true, type: "array" }, { name: "coordinateSpace", optional: true, type: "string" }, { name: "captureHash", optional: true, type: "string" }, { name: "observationId", optional: true, type: "string" }, { name: "deliveredWidth", optional: true, type: "integer" }, { name: "deliveredHeight", optional: true, type: "integer" }], resultType: "browser_input", manual: "browser.move(\"bt-1\", x, y) dispatches one mouseMoved and presses no button, so nothing is held. browser.move(\"bt-1\", elementId=\"el-17\") hovers at the element's validated interaction point. Target what you see in a screenshot with coordinateSpace image; Moriarty converts internally." },
      { name: "scroll", purpose: "Dispatch a wheel scroll over one identified tab.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "x", optional: true, type: "integer" }, { name: "y", optional: true, type: "integer" }, { name: "deltaX", optional: true, type: "integer" }, { name: "deltaY", optional: true, type: "integer" }, { name: "coordinateSpace", optional: true, type: "string" }, { name: "captureHash", optional: true, type: "string" }, { name: "observationId", optional: true, type: "string" }, { name: "deliveredWidth", optional: true, type: "integer" }, { name: "deliveredHeight", optional: true, type: "integer" }], resultType: "browser_input", manual: "browser.scroll(\"bt-1\") wheels at the centre of the page's viewport; deltaY=300 wheels by a delta; give x and y to scroll over a point. The coordinate space applies to the point, never to the delta." },
      { name: "drag", purpose: "Press at one coordinate, move to another in bounded steps, then release.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "fromX", optional: false, positional: true }, { name: "fromY", optional: false, positional: true }, { name: "toX", optional: false, positional: true }, { name: "toY", optional: false, positional: true }, { name: "button", optional: true, type: "string" }, { name: "steps", optional: true, type: "integer" }, { name: "modifiers", optional: true, type: "array" }, { name: "coordinateSpace", optional: true, type: "string" }, { name: "captureHash", optional: true, type: "string" }, { name: "observationId", optional: true, type: "string" }, { name: "deliveredWidth", optional: true, type: "integer" }, { name: "deliveredHeight", optional: true, type: "integer" }], resultType: "browser_input", manual: "browser.drag(\"bt-1\", fromX, fromY, toX, toY) presses at the start, moves in interpolated steps and releases at the end; the release happens even when the sequence fails, so no button is left held. Both endpoints are in the same coordinate space." },
      { name: "type", purpose: "Insert text into the focused element of one identified tab.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "text", optional: false, positional: true }], resultType: "browser_input", manual: "browser.type(\"bt-1\", \"Example text\") uses Input.insertText: one bounded command that enters the text as entered, never a synthesised key sequence. Text above the bound is refused, not truncated." },
      { name: "key", purpose: "Press one key, or one key with modifier combinations, on one identified tab.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "key", optional: false, positional: true }, { name: "modifiers", optional: true, type: "array" }, { name: "text", optional: true }], resultType: "browser_input", manual: "browser.key(\"bt-1\", \"Enter\") dispatches keyDown then keyUp; browser.key(\"bt-1\", \"a\", modifiers=[\"Ctrl\"]) carries the CDP modifier bitmask and suppresses the character text, so the combination is not typed. text overrides the derived character." },
      { name: "viewport", purpose: "Query, configure or reset device-metrics viewport emulation for one identified tab.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "width", optional: true, type: "integer" }, { name: "height", optional: true, type: "integer" }, { name: "deviceScaleFactor", optional: true }, { name: "reset", optional: true, type: "boolean" }], resultType: "browser_viewport", manual: "browser.viewport(\"bt-1\") is a read: it reports the emulated and live CSS viewport. browser.viewport(\"bt-1\", width=1080, height=1920) applies Emulation.setDeviceMetricsOverride to that tab only; the visible editor's dimensions are unchanged and no other tab is touched. browser.viewport(\"bt-1\", reset=true) clears the override. Configuration and reset are mutations." },
      { name: "inspect", purpose: "Bounded structural inspection of one identified tab's rendered document, issuing opaque element references for later interaction.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "text", optional: true, type: "string" }, { name: "selector", optional: true, type: "string" }, { name: "interactive", optional: true, type: "boolean" }, { name: "visible", optional: true, type: "boolean" }, { name: "limit", optional: true, type: "integer" }, { name: "geometry", optional: true, type: "boolean" }, { name: "styles", optional: true, type: "boolean" }], resultType: "browser_elements", manual: "browser.inspect(\"bt-1\") walks the document — ordinary elements, custom elements, open and nested Shadow DOM, slotted content and same-origin frames — bounded, and issues an opaque el-N reference per element. browser.inspect(\"bt-1\", text=\"TEST LIGHT\") or selector=\"lcars-selector\" targets a match; interactive=true, visible=true lists actionable controls. Geometry and computed styles are reported only when geometry or styles is explicitly requested. Closed Shadow DOM is not reachable from this host's inspection surface and is said so. This is a read and needs no approval." },
      { name: "console", purpose: "Bounded, read-only observation of one identified tab's console messages and JavaScript exceptions.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "level", optional: true, type: "string" }, { name: "limit", optional: true, type: "integer" }], resultType: "browser_console", manual: "browser.console(\"bt-1\", level=\"error\", limit=20) reports captured JavaScript exceptions, console messages and browser-reported errors, distinguished by kind. Collection begins when the collector first starts for the tab; messages emitted before that were never captured and are not claimed. This is a read and needs no approval; console information never enters ordinary operation results." },
      { name: "diagnostics", purpose: "Report the coordinate mappings retained for one browser tab when targeting is inaccurate or a mapping is unavailable.", parameters: [{ name: "tabId", optional: true, type: "string", positional: true }], resultType: "browser_diagnostics", manual: "browser.diagnostics(\"bt-1\") is a read reporting the coordinate mappings retained for that tab, newest last. Ordinary operations do not report them; ask explicitly when targeting is inaccurate or a mapping is unavailable. browser.diagnostics() reports every tab." },
      { name: "calibrate", purpose: "Bounded measurement of targeting accuracy for one identified tab: dispatch fidelity, the image-to-CSS transformation and, when requested, model visual targeting — measured separately and never conflated.", parameters: [{ name: "tabId", optional: false, positional: true }, { name: "apply", optional: true, type: "boolean" }, { name: "inspect", optional: true, type: "boolean" }, { name: "reset", optional: true, type: "boolean" }, { name: "targets", optional: true, type: "integer" }, { name: "classC", optional: true, type: "boolean" }, { name: "keepTab", optional: true, type: "boolean" }], resultType: "browser_calibration", manual: "browser.calibrate(\"bt-1\") is a read: it measures dispatch fidelity and the image-to-CSS transformation deterministically and reports validation, confidence and guidance. browser.calibrate(\"bt-1\", inspect=true) reads the stored mapping; reset=true drops it; apply=true promotes a validated mapping and requires approval. Calibration never writes moriarty.browser.coordinateScaleFactor; it may only propose the measured factor. Raw mapping numbers are retained and served only by an explicit diagnostic request." },
      { name: "man", purpose: "Retrieve scoped Browser usage instructions.", parameters: [{ name: "address", optional: true, type: "string", shorthandIndex: 0 }], resultType: "moriarty_manual", manual: "browser.man() or browser.screenshot.man()" }
    ]
})

/** The browser implementation handlers, bound onto the declared contract by existing
 *  consumers and by a capability provider's lazy initialization upon invocation. */
const browserHandlers = (
  adapter: NativeBrowserAdapter,
  approve?: (detail: string) => Promise<boolean>
): Record<string, (args: Record<string, unknown>) => Promise<unknown>> => ({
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
    // Inspect and console are reads: bounded structural and console observations, reduced to
    // their model-facing shapes here, with no approval wiring required.
    inspect: async (args) => ({
      ok: true,
      resultType: "browser_elements",
      result: modelFacingInspect(await adapter.inspect(String(args.tabId ?? ""), inspectArgs(args)))
    }),
    console: async (args) => ({
      ok: true,
      resultType: "browser_console",
      result: modelFacingConsole(await adapter.console(String(args.tabId ?? ""), consoleArgs(args)))
    }),
    // The only route to complete conversion metadata. A read, so it needs no approval wiring.
    diagnostics: async (args) => {
      const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined
      const mappings = adapter.coordinateDiagnostics(tabId)
      return { ok: true, resultType: "browser_diagnostics", result: { tabId: tabId ?? null, retained: mappings.length, mappings } }
    },
    // Calibration: diagnostic, inspect and reset are reads; apply is a mutation behind approval.
    // The model-facing shape carries measurement classes, validation and guidance, never the raw
    // mapping numbers.
    calibrate: async (args) => {
      if (args.apply === true || args.apply === "true") {
        const refusal = await refuseMutation("calibrate", args, approve)
        if (refusal) return refusal
      }
      const result = await adapter.calibrate(String(args.tabId ?? ""), calibrateArgs(args))
      return { ok: true, resultType: "browser_calibration", result: modelFacingCalibrate(result) }
    },
    man: async (args) => moriartyHierarchy.man(typeof args.address === "string" ? args.address : "browser")
  })
/**
 * Declare the browser capability without binding any implementation: the declaration is
 * established independently of the legacy chat lifecycle, so a capability provider can
 * declare it at activation and the participant can announce it when it connects. A host
 * without the browser capability stays absent: the declaration is made only when the
 * host exposes the capability.
 */
export const declareBrowserCapabilities = (hierarchy: MoriartyHierarchyRegistry = moriartyHierarchy): void =>
{
  registerUniversalParameterVocabulary(hierarchy)
  hierarchy.registerParameter({ name: "url", type: "string", description: "A URL or URI used to identify a browser destination or Git remote." })
  hierarchy.registerParameter({ name: "tabId", type: "string", description: "A Moriarty-issued browser tab id (bt-n) from browser.list()." })
  hierarchy.registerParameter({ name: "pageId", type: "string", description: "An explicit native LM-tool page id, used only when tab identity cannot be established by handle." })
  hierarchy.registerParameter({ name: "waitMs", type: "integer", description: "Milliseconds to wait after a refresh for the page to settle.", constraints: "A non-negative integer; bounded by the host's own limit." })
  // Targeting an observed image is the natural route: the model sends the pixel position it sees
  // and Moriarty converts. The conversion mathematics is not taught here, so no arithmetic is asked
  // of the model. Absent coordinateSpace keeps its existing meaning exactly: CSS viewport pixels.
  hierarchy.registerParameter({ name: "x", type: "integer", description: "The x coordinate a browser input operation targets.", constraints: "Send the pixel position you see in a screenshot with coordinateSpace image; Moriarty converts it internally. Absent coordinateSpace means CSS viewport pixels of the tab." })
  hierarchy.registerParameter({ name: "y", type: "integer", description: "The y coordinate a browser input operation targets.", constraints: "Send the pixel position you see in a screenshot with coordinateSpace image; Moriarty converts it internally." })
  hierarchy.registerParameter({ name: "fromX", type: "integer", description: "The CSS viewport x coordinate a drag starts at." })
  hierarchy.registerParameter({ name: "fromY", type: "integer", description: "The CSS viewport y coordinate a drag starts at." })
  hierarchy.registerParameter({ name: "toX", type: "integer", description: "The CSS viewport x coordinate a drag ends at." })
  hierarchy.registerParameter({ name: "toY", type: "integer", description: "The CSS viewport y coordinate a drag ends at." })
  hierarchy.registerParameter({ name: "deltaX", type: "integer", description: "Horizontal wheel scroll amount in CSS viewport pixels.", constraints: "Positive scrolls right; a non-zero deltaX or deltaY is required." })
  hierarchy.registerParameter({ name: "deltaY", type: "integer", description: "Vertical wheel scroll amount in CSS viewport pixels.", constraints: "Positive scrolls down." })
  hierarchy.registerParameter({ name: "button", type: "string", description: "The mouse button an input operation presses.", constraints: "left, right or middle; absent means left." })
  hierarchy.registerParameter({ name: "clickCount", type: "integer", description: "How many press/release pairs a click dispatches.", constraints: "1 is a single click, 2 a double click; bounded by the adapter." })
  hierarchy.registerParameter({ name: "modifiers", type: "array", description: "Modifier keys held during an input operation.", constraints: "An array of Alt, Control, Meta or Shift (Ctrl and Cmd spellings are accepted). Never an encoded string." })
  // Text doubles as the inspect filter: the same string enters input or matches elements.
  hierarchy.registerParameter({ name: "text", type: "string", description: "Text a browser input operation enters, or the text browser.inspect matches elements against.", constraints: "A non-empty string; bounded by the adapter and refused rather than truncated." })
  hierarchy.registerParameter({ name: "key", type: "string", description: "One key a browser key operation presses.", constraints: "A single character or a named key such as Enter, Tab, Escape, ArrowDown, F5." })
  hierarchy.registerParameter({ name: "width", type: "integer", description: "The emulated viewport width in CSS pixels.", constraints: "A positive integer bounded by the adapter." })
  hierarchy.registerParameter({ name: "height", type: "integer", description: "The emulated viewport height in CSS pixels.", constraints: "A positive integer bounded by the adapter." })
  hierarchy.registerParameter({ name: "reset", type: "boolean", description: "Return the tab to its baseline: the host-controlled viewport for browser.viewport, or drop the tab's calibration mapping for browser.calibrate.", constraints: "True clears the device-metrics override; the other dimensions are then ignored. For calibration it drops the stored mapping only." })
  hierarchy.registerParameter({ name: "steps", type: "integer", description: "Interpolated pointer moves between a drag's endpoints.", constraints: "A positive integer bounded by the adapter; absent means 5." })
  // Coordinate space: Moriarty converts internally, so a model never performs the arithmetic.
  hierarchy.registerParameter({ name: "coordinateSpace", type: "string", description: "The coordinate space x/y, or a drag's endpoints, are expressed in.", constraints: "image is the pixel position you see in the screenshot; css (the default) is CSS viewport pixels. Moriarty converts internally; the model performs no arithmetic." })
  hierarchy.registerParameter({ name: "captureHash", type: "string", description: "The content hash of the browser.screenshot capture a coordinate was derived from.", constraints: "The SHA-256 the screenshot result reports. A mismatch is reported as stale, never silently used." })
  hierarchy.registerParameter({ name: "observationId", type: "string", description: "The recorded observation UUID of the screenshot a coordinate was derived from.", constraints: "Associated with the capture when the host wiring supplies one; reported as unverified otherwise." })
  hierarchy.registerParameter({ name: "deliveredWidth", type: "integer", description: "The width in pixels of the image the model was actually given.", constraints: "A positive integer bounded by the adapter; needed when a delivery step rescaled the capture." })
  hierarchy.registerParameter({ name: "deliveredHeight", type: "integer", description: "The height in pixels of the image the model was actually given.", constraints: "A positive integer bounded by the adapter." })
  hierarchy.registerParameter({ name: "elementId", type: "string", description: "An opaque Moriarty-issued element reference (el-N) from browser.inspect(), as an alternative to coordinates.", constraints: "Scoped to the originating tab and document lifecycle; a stale, foreign or disabled target refuses with its exact reason." })
  hierarchy.registerParameter({ name: "selector", type: "string", description: "A CSS selector browser.inspect matches elements against.", constraints: "A non-empty selector string; a selector that cannot be matched is named, not guessed." })
  hierarchy.registerParameter({ name: "interactive", type: "boolean", description: "Restrict browser.inspect to interactive elements.", constraints: "True returns only elements the page reports as interactive." })
  hierarchy.registerParameter({ name: "visible", type: "boolean", description: "Restrict browser.inspect to visible elements.", constraints: "True returns only elements the page reports as visible." })
  hierarchy.registerParameter({ name: "level", type: "string", description: "Console level filter for browser.console.", constraints: "error, warning, info or all; exceptions always count as errors." })
  hierarchy.registerParameter({ name: "geometry", type: "boolean", description: "Report bounding rectangles, content dimensions, padding, margins, font metrics and clipping for inspected elements.", constraints: "An explicit request only; never part of an ordinary inspection." })
  hierarchy.registerParameter({ name: "styles", type: "boolean", description: "Report a bounded subset of relevant computed styles for inspected elements.", constraints: "An explicit request only; never the complete computed style list." })
  hierarchy.registerParameter({ name: "apply", type: "boolean", description: "Promote the validated calibration mapping to this tab's authoritative coordinate source (browser.calibrate).", constraints: "A mutation: it requires the host's approval wiring. An unvalidated mapping is never applied." })
  hierarchy.registerParameter({ name: "targets", type: "integer", description: "Bounded sample count for one calibration run.", constraints: "A positive integer bounded by the adapter; absent means 6, bound 12." })
  hierarchy.registerParameter({ name: "classC", type: "boolean", description: "Request the model-assisted visual targeting class of browser.calibrate.", constraints: "Runs only on an isolated inference surface; its intermediates never enter the parent conversation." })
  hierarchy.registerParameter({ name: "keepTab", type: "boolean", description: "Keep a calibration run's own tab open instead of closing it.", constraints: "Calibration tabs are closed by default; keeping one never affects any other tab." })
  hierarchy.registerNamespace(browserNamespaceContract())
  hierarchy.registerResult({ type: "browser_tabs", fields: ["tabs"], operations: ["query", "grep", "man"], manual: "The window's browser tabs with Moriarty-issued ids." })
  hierarchy.registerResult({ type: "browser_tab", fields: ["id", "url", "title", "mode"], operations: ["query", "grep", "man"], manual: "One opened browser tab." })
  hierarchy.registerResult({ type: "browser_refresh", fields: ["id", "url", "mode", "settledMs", "responded"], operations: ["query", "grep", "man"], manual: "One reloaded browser tab." })
  hierarchy.registerResult({ type: "browser_image", fields: ["contentHash", "byteLength", "mimeType", "mode", "tabId", "url"], operations: ["query", "grep", "man"], manual: "One captured viewport image, addressed by content hash; the bytes travel as an image part. Target what you see by sending that image's pixel position with coordinateSpace image; Moriarty converts internally, so the measured mapping is not reported here." })
  hierarchy.registerResult({ type: "browser_input", fields: ["tabId", "mode", "events", "geometryStale", "recovery"], operations: ["query", "grep", "man"], manual: "One dispatched browser input sequence on an identified tab: the event names sent in order and the resulting state. Conversion details are retained internally and reported only by browser.diagnostics()." })
  hierarchy.registerResult({ type: "browser_viewport", fields: ["tabId", "emulated", "mode"], operations: ["query", "grep", "man"], manual: "One tab's viewport state: emulated dimensions and device scale factor when emulation is applied, and the live CSS viewport the host reports." })
  hierarchy.registerResult({ type: "browser_elements", fields: ["tabId", "url", "matched", "elements"], operations: ["query", "grep", "man"], manual: "Bounded structural elements of one tab with opaque el-N references: tag, text, role, interactive/disabled/visible state and viewport intersection. Geometry and styles appear only when explicitly requested; traversal internals and conversion detail never appear." })
  hierarchy.registerResult({ type: "browser_console", fields: ["tabId", "collectingSince", "retained", "entries"], operations: ["query", "grep", "man"], manual: "Captured console messages, JavaScript exceptions and browser-reported errors for one tab, bounded by level and limit, with the collection window stated. Earlier messages were never captured and are not claimed." })
  hierarchy.registerResult({ type: "browser_diagnostics", fields: ["tabId", "retained", "mappings"], operations: ["query", "grep", "man"], manual: "The coordinate mappings retained for browser tabs, newest last, with the complete conversion metadata each applied. Reported only on an explicit request, so ordinary operations stay free of implementation detail." })
  hierarchy.registerResult({ type: "browser_calibration", fields: ["tabId", "executed", "accuracy", "samples", "applied", "guidance"], operations: ["query", "grep", "man"], manual: "One bounded calibration measurement for a tab: the three accuracy classes as measured flags and residuals, validation, confidence, the setting proposal and actionable guidance. Raw mapping numbers are retained internally and served only by an explicit diagnostic request." })
  hierarchy.registerResult({ type: "browser_close", fields: ["id", "closed", "mode"], operations: ["query", "grep", "man"], manual: "One closed browser tab." })
}

/** Bind the browser implementation onto the declared contract. Existing consumers keep
 *  their own binding exactly as before; a capability provider binds lazily upon invocation. */
export const bindBrowserHandlers = (
  adapter: NativeBrowserAdapter,
  approve?: (detail: string) => Promise<boolean>,
  hierarchy: MoriartyHierarchyRegistry = moriartyHierarchy
): void =>
{
  hierarchy.registerNamespace(browserNamespaceContract(), browserHandlers(adapter, approve))
}

export const registerBrowserHierarchy = (adapter: NativeBrowserAdapter, approve?: (detail: string) => Promise<boolean>): void =>
{
  declareBrowserCapabilities()
  bindBrowserHandlers(adapter, approve)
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

const imageResult = (captured: { image: BrowserImage; mode: string; tabId: string; url: string }, summary: string): ToolResult => {
  // The model-facing payload carries the image, its identity and how to target it. The measured
  // mapping, the device scale factor and the conversion basis are retained by the adapter and
  // served only on an explicit diagnostic request, so a successful capture never teaches the
  // model the conversion pipeline it has no reason to consider.
  const measured = captured.image.geometry !== undefined && captured.image.geometry.cssWidth !== undefined
  const facing = modelFacingScreenshot({
    contentHash: captured.image.contentHash,
    byteLength: captured.image.byteLength,
    mimeType: captured.image.mimeType,
    mode: captured.mode,
    tabId: captured.tabId,
    url: captured.url,
    measured
  })
  return {
    output: redactImplementationDetails({ ok: true, resultType: "browser_image", result: facing }),
    summary,
    images: [{
      data: captured.image.data,
      mimeType: captured.image.mimeType,
      byteLength: captured.image.byteLength,
      description: captured.image.description
    }]
  }
}

export const browserTool = (adapter: NativeBrowserAdapter, options: { approve?: (detail: string) => Promise<boolean> } = {}): Tool => {
  registerBrowserHierarchy(adapter, options.approve)

  const failureOf = (error: unknown): ToolResult =>
    error instanceof BrowserNotFoundError
      ? jsonError("TAB_NOT_FOUND", error.message, "Call browser.list() to see the current tab ids.", "missing_target")
      : error instanceof BrowserArgumentError
        ? jsonError(
            "INVALID_ARGUMENT",
            error.message,
            // A coordinate that cannot be resolved gets a route to observation or calibration,
            // never the arithmetic that would replace the conversion Moriarty already performs.
            /coordinateSpace "image" cannot be resolved/.test(error.message)
              ? UNRESOLVABLE_MAPPING_RECOVERY
              : /refuses image-space targeting/.test(error.message)
                ? STALE_TARGETING_RECOVERY
                : /elementId/.test(error.message)
                  ? "Run browser.inspect to issue fresh element references for this tab; stale, foreign or disabled targets refuse with their exact reason."
                  : "Read browser.man() for the argument contract of this operation.",
            "malformed_arguments"
          )
        : error instanceof BrowserCapabilityError
          ? jsonError("CAPABILITY_UNAVAILABLE", error.message, "Check browser.man() and the capabilities reported by browser.list(); this host may not expose the needed surface.")
          : jsonError("BROWSER_OPERATION_FAILED", error instanceof Error ? error.message : String(error), "Retry, or inspect the tab with browser.list().")

  const run = async (raw: ToolArguments, _context?: ToolContext): Promise<ToolResult> => {
    const expression = firstText(raw, ["expression", "call", "invocation"])
    if (expression) {
      const chain = moriartyHierarchy.parseChain(expression)
      if (!chain) return jsonError("INVALID_INVOCATION", `Invalid hierarchical invocation: ${expression}`, "Use a registered dotted call such as browser.list() or browser.screenshot(\"bt-1\").", "malformed_arguments", expression)
      try {
        const result = await moriartyHierarchy.invokeChain(chain) as { ok?: boolean; resultType?: string; error?: { code?: string; message?: string }; result?: unknown }
        if (result?.ok === false) return jsonError(result.error?.code ?? "INVALID_INVOCATION", result.error?.message ?? "Hierarchical invocation failed", "Use browser.man() to inspect available contracts.", "application_failed", expression)
        if (result && typeof result === "object" && result.resultType === "browser_image" && "image" in (result.result as object))
          return imageResult(result.result as { image: BrowserImage; mode: string; tabId: string; url: string }, `browser · screenshot ${result.result && (result.result as { tabId?: string }).tabId}`)
        // The chained path is reduced identically: an input result crossing this boundary carries
        // no conversion detail however it was invoked.
        if (result && typeof result === "object" && result.resultType === "browser_input")
          return inputEnvelope(result.result as BrowserInputResult, hierarchicalToolActivity("browser", expression))
        if (result && typeof result === "object" && result.resultType === "browser_elements")
          return envelope(modelFacingInspect(result.result as Parameters<typeof modelFacingInspect>[0]), "browser_elements", hierarchicalToolActivity("browser", expression))
        if (result && typeof result === "object" && result.resultType === "browser_console")
          return envelope(modelFacingConsole(result.result as Parameters<typeof modelFacingConsole>[0]), "browser_console", hierarchicalToolActivity("browser", expression))
        if (result && typeof result === "object" && result.resultType === "browser_calibration")
          return envelope(modelFacingCalibrate(result.result as Parameters<typeof modelFacingCalibrate>[0]), "browser_calibration", hierarchicalToolActivity("browser", expression))
        return envelope(result?.result ?? result, result?.resultType ?? "browser_result", hierarchicalToolActivity("browser", expression))
      } catch (error) {
        return failureOf(error)
      }
    }

    const operation = firstText(raw, ["operation"])
    if (!operation) return jsonError("MISSING_ARGUMENT", "browser needs an operation or hierarchical invocation", "Use browser.list(), browser.open(\"https://…\"), browser.refresh(\"bt-1\"), browser.screenshot({\"tabId\":…}), or browser.close({\"tabId\":…}).", "missing_argument")

    try {
      if (operation === "list") {
        const result = await adapter.list()
        return envelope(result, "browser_tabs", `browser · listed ${result.tabs.length} tab${result.tabs.length === 1 ? "" : "s"}`)
      }
      if (operation === "open") {
        const url = firstText(raw, ["url"])
        if (!url) return jsonError("MISSING_ARGUMENT", "browser.open needs a url", "Send url as an absolute URL, e.g. browser.open(\"https://example.test\").", "missing_argument")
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
        return inputEnvelope(result, `browser · ${operation} ${result.tabId} · ${result.events.join(", ")}`)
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
      if (operation === "inspect") {
        const tabId = firstText(raw, ["tabId"])
        if (!tabId) return jsonError("MISSING_ARGUMENT", "browser.inspect needs a tabId", "Send tabId as a Moriarty-issued id from browser.list().", "missing_argument")
        const result = await adapter.inspect(tabId, inspectArgs(raw))
        return envelope(modelFacingInspect(result), "browser_elements", `browser · inspected ${tabId} · ${result.matched} element${result.matched === 1 ? "" : "s"}`)
      }
      if (operation === "console") {
        const tabId = firstText(raw, ["tabId"])
        if (!tabId) return jsonError("MISSING_ARGUMENT", "browser.console needs a tabId", "Send tabId as a Moriarty-issued id from browser.list().", "missing_argument")
        const result = await adapter.console(tabId, consoleArgs(raw))
        return envelope(modelFacingConsole(result), "browser_console", `browser · console ${tabId} · ${result.entries.length} entr${result.entries.length === 1 ? "y" : "ies"} retained`)
      }
      if (operation === "calibrate") {
        const tabId = firstText(raw, ["tabId"])
        if (!tabId) return jsonError("MISSING_ARGUMENT", "browser.calibrate needs a tabId", "Send tabId as a Moriarty-issued id from browser.list().", "missing_argument")
        if (raw.apply === true || raw.apply === "true") {
          const refusal = await refuseMutation("calibrate", raw, options.approve)
          if (refusal) return jsonError(refusal.error.code, refusal.error.message, "Applying a calibration mapping changes the tab's coordinate authority and requires the host's approval wiring.", "permission_denied")
        }
        const result = await adapter.calibrate(tabId, calibrateArgs(raw))
        return envelope(modelFacingCalibrate(result), "browser_calibration", `browser · calibrate ${tabId} · ${result.applied ? "applied" : "measured"} · ${result.samples} sample(s)`)
      }
      if (operation === "diagnostics") {
        const tabId = firstText(raw, ["tabId"])
        // The only route to complete conversion metadata: retained mappings, newest last. It is a
        // read, explicitly requested, and never part of an ordinary operation's payload.
        const mappings = adapter.coordinateDiagnostics(tabId ?? undefined)
        return envelope({ tabId: tabId ?? null, retained: mappings.length, mappings }, "browser_diagnostics", `browser · coordinate diagnostics · ${tabId ?? "all tabs"} · ${mappings.length} retained mapping(s)`)
      }
      if (operation === "man") {
        const result = moriartyHierarchy.man(firstText(raw, ["address"]) ?? "browser")
        return envelope(result.result, "moriarty_manual", "browser · man")
      }
      return jsonError("UNKNOWN_METHOD", `Unknown browser operation ${operation}`, "Use browser.list(), browser.open(), browser.refresh(), browser.screenshot(), browser.close(), browser.click(), browser.move(), browser.scroll(), browser.drag(), browser.type(), browser.key(), browser.viewport(), browser.inspect(), browser.console(), browser.calibrate(), browser.diagnostics(), or browser.man().", "malformed_arguments")
    } catch (error) {
      return failureOf(error)
    }
  }

  return {
    name: "browser",
    description: "Operate the native integrated browser tabs of this editor window: discover tabs the user opened and authenticated, open, refresh, screenshot and close specifically identified tabs, structurally inspect them, dispatch mouse, keyboard, scroll, drag, text and viewport control to them, observe their console, calibrate targeting accuracy, and reference inspected elements by opaque ids. Use browser.list(), browser.inspect({tabId}), browser.click({tabId, elementId}), browser.screenshot({tabId}), browser.type({tabId, text}), browser.console({tabId}) or dotted hierarchical expressions.",
    guidance: "Use browser.list() first to discover tab ids. Inspect with browser.inspect({tabId}) to identify elements; reference them by their el-N ref in browser.click or browser.move. Screenshots return image evidence as an image part, never as base64 text; to act on what you see, send that image's pixel position as x and y with coordinateSpace image — Moriarty converts internally, so perform no coordinate arithmetic. Console observation is retrieved explicitly with browser.console({tabId}) and never enters ordinary results. Input operations (click, move, scroll, drag, type, key) and viewport configuration are mutations and require approval; list, screenshot, inspect, console, a viewport query, diagnostics and a diagnostic calibration are reads; applying a calibration mapping is a mutation.",
    parameters: [
      { name: "operation", description: "One of list, open, refresh, screenshot, close, click, move, scroll, drag, type, key, viewport, inspect, console, calibrate, diagnostics, query, grep, man.", type: "string", optional: true },
      { name: "url", description: "The URL browser.open opens in a new native tab.", type: "string", optional: true },
      { name: "tabId", description: "A Moriarty-issued tab id from browser.list().", type: "string", optional: true },
      { name: "pageId", description: "An explicit native LM-tool page id for screenshot when handle identity is unavailable.", type: "string", optional: true },
      { name: "waitMs", description: "Milliseconds to wait after refresh for the page to settle.", type: "integer", optional: true },
      { name: "x", description: "The x coordinate an input operation targets: the pixel position you see in a screenshot with coordinateSpace image.", type: "integer", optional: true },
      { name: "y", description: "The y coordinate an input operation targets: the pixel position you see in a screenshot with coordinateSpace image.", type: "integer", optional: true },
      { name: "fromX", description: "The x coordinate a drag starts at, in the same space as its endpoints.", type: "integer", optional: true },
      { name: "fromY", description: "The y coordinate a drag starts at, in the same space as its endpoints.", type: "integer", optional: true },
      { name: "toX", description: "The x coordinate a drag ends at, in the same space as its endpoints.", type: "integer", optional: true },
      { name: "toY", description: "The y coordinate a drag ends at, in the same space as its endpoints.", type: "integer", optional: true },
      { name: "deltaX", description: "Horizontal wheel scroll amount in CSS viewport pixels.", type: "integer", optional: true },
      { name: "deltaY", description: "Vertical wheel scroll amount in CSS viewport pixels.", type: "integer", optional: true },
      { name: "button", description: "Mouse button for click or drag: left, right or middle.", type: "string", optional: true },
      { name: "clickCount", description: "Press/release pairs for click: 1 single, 2 double.", type: "integer", optional: true },
      { name: "modifiers", description: "Modifier keys held during an input operation, for example [\"Ctrl\"].", type: "array", optional: true },
      { name: "text", description: "Text browser.type inserts, the character browser.key produces, or the text browser.inspect matches elements against.", type: "string", optional: true },
      { name: "key", description: "One key for browser.key: a character or a named key such as Enter.", type: "string", optional: true },
      { name: "width", description: "Emulated viewport width in CSS pixels.", type: "integer", optional: true },
      { name: "height", description: "Emulated viewport height in CSS pixels.", type: "integer", optional: true },
      { name: "deviceScaleFactor", description: "Device pixel ratio a viewport emulation applies; fractional values such as 1.5 are accepted.", type: "integer", optional: true },
      { name: "reset", description: "Return the tab to the host-controlled viewport.", type: "boolean", optional: true },
      { name: "steps", description: "Interpolated pointer moves between a drag's endpoints.", type: "integer", optional: true },
      { name: "coordinateSpace", description: "The space x/y or a drag's endpoints are in: image is the pixel position you see in the screenshot; css (default) is CSS viewport pixels. Moriarty converts internally.", type: "string", optional: true },
      { name: "captureHash", description: "The content hash of the browser.screenshot capture the coordinates were derived from.", type: "string", optional: true },
      { name: "observationId", description: "The recorded observation UUID of the screenshot the coordinates were derived from.", type: "string", optional: true },
      { name: "deliveredWidth", description: "The width in pixels of the image the model was actually given.", type: "integer", optional: true },
      { name: "deliveredHeight", description: "The height in pixels of the image the model was actually given.", type: "integer", optional: true },
      { name: "elementId", description: "An opaque el-N element reference from browser.inspect(), an alternative to x and y.", type: "string", optional: true },
      { name: "selector", description: "A CSS selector browser.inspect matches elements against.", type: "string", optional: true },
      { name: "interactive", description: "Restrict browser.inspect to interactive elements.", type: "boolean", optional: true },
      { name: "visible", description: "Restrict browser.inspect to visible elements.", type: "boolean", optional: true },
      { name: "limit", description: "Bound on inspect elements or console entries.", type: "integer", optional: true },
      { name: "level", description: "Console level filter: error, warning, info or all.", type: "string", optional: true },
      { name: "geometry", description: "Report element geometry measurements when inspecting.", type: "boolean", optional: true },
      { name: "styles", description: "Report relevant computed styles when inspecting.", type: "boolean", optional: true },
      { name: "apply", description: "Promote the validated calibration mapping to this tab's authoritative coordinate source; a mutation requiring approval.", type: "boolean", optional: true },
      { name: "targets", description: "Bounded sample count for a calibration run (default 6, bound 12).", type: "integer", optional: true },
      { name: "classC", description: "Request the model-assisted visual targeting class, which runs only on an isolated inference surface.", type: "boolean", optional: true },
      { name: "keepTab", description: "Keep a calibration run's own tab open instead of closing it.", type: "boolean", optional: true },
      { name: "expression", description: "A safe dotted hierarchical invocation, for example browser.list() or browser.screenshot(\"bt-1\").", type: "string", optional: true }
    ],
    schema: {
      type: "object",
      properties: {
        operation: { type: "string", description: "list | open | refresh | screenshot | close | click | move | scroll | drag | type | key | viewport | inspect | console | calibrate | diagnostics | query | grep | man" },
        url: { type: "string", description: "Absolute URL for browser.open." },
        tabId: { type: "string", description: "Moriarty-issued browser tab id from browser.list()." },
        pageId: { type: "string", description: "Explicit LM-tool page id for screenshot." },
        waitMs: { type: "integer", description: "Settle wait after refresh, in milliseconds." },
        x: { type: "number", description: "Target x: the image pixel position you see with coordinateSpace image." },
        y: { type: "number", description: "Target y: the image pixel position you see with coordinateSpace image." },
        fromX: { type: "number", description: "Drag start x, CSS viewport coordinates." },
        fromY: { type: "number", description: "Drag start y, CSS viewport coordinates." },
        toX: { type: "number", description: "Drag end x, CSS viewport coordinates." },
        toY: { type: "number", description: "Drag end y, CSS viewport coordinates." },
        deltaX: { type: "number", description: "Horizontal wheel scroll amount." },
        deltaY: { type: "number", description: "Vertical wheel scroll amount." },
        button: { type: "string", description: "left | right | middle." },
        clickCount: { type: "integer", description: "Press/release pairs for a click." },
        modifiers: { type: "array", items: { type: "string" }, description: "Alt, Control, Meta or Shift." },
        text: { type: "string", description: "Text for browser.type, the character for browser.key, or the inspect text filter." },
        key: { type: "string", description: "One key for browser.key." },
        width: { type: "integer", description: "Emulated viewport width." },
        height: { type: "integer", description: "Emulated viewport height." },
        deviceScaleFactor: { type: "number", description: "Device pixel ratio for viewport emulation." },
        reset: { type: "boolean", description: "Return the tab to the host-controlled viewport." },
        steps: { type: "integer", description: "Interpolated drag moves." },
        coordinateSpace: { type: "string", description: "css (default, CSS viewport pixels) or image (pixels of the delivered image)." },
        captureHash: { type: "string", description: "Content hash of the screenshot capture a coordinate came from." },
        observationId: { type: "string", description: "Recorded observation UUID of the screenshot a coordinate came from." },
        deliveredWidth: { type: "integer", description: "Width in pixels of the image actually delivered to the model." },
        deliveredHeight: { type: "integer", description: "Height in pixels of the image actually delivered to the model." },
        elementId: { type: "string", description: "An opaque el-N element reference from browser.inspect()." },
        selector: { type: "string", description: "CSS selector for browser.inspect." },
        interactive: { type: "boolean", description: "Interactive-only inspection filter." },
        visible: { type: "boolean", description: "Visible-only inspection filter." },
        limit: { type: "integer", description: "Bound on inspect elements or console entries." },
        level: { type: "string", description: "error | warning | info | all." },
        geometry: { type: "boolean", description: "Explicit geometry measurements for inspected elements." },
        styles: { type: "boolean", description: "Explicit computed-style subset for inspected elements." },
        apply: { type: "boolean", description: "Promote a validated calibration mapping; requires approval." },
        targets: { type: "integer", description: "Bounded calibration sample count." },
        classC: { type: "boolean", description: "Request model-assisted visual targeting calibration." },
        keepTab: { type: "boolean", description: "Keep a calibration tab open." },
        expression: { type: "string", description: "A registered dotted invocation expression." }
      }
    },
    readOnly: false,
    readOnlyFor: (args) => {
      const operation = typeof args.operation === "string" ? args.operation : undefined
      // A viewport query reads; configuring or resetting emulation changes the tab.
      if (operation === "viewport") return !viewportConfigures(args)
      // Calibration measures and reads by default; applying a validated mapping changes the tab's coordinate authority.
      if (operation === "calibrate") return !(args.apply === true || args.apply === "true")
      return operation !== undefined ? READ_METHODS.has(operation) : false
    },
    ownContract: true,
    run
  }
}