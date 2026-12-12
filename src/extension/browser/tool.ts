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
import type { BrowserImage } from "./types"
import { BrowserCapabilityError, BrowserNotFoundError, NativeBrowserAdapter } from "./adapter"

const READ_METHODS = new Set(["list", "screenshot", "query", "grep", "man"])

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

const registerBrowserHierarchy = (adapter: NativeBrowserAdapter, approve?: (detail: string) => Promise<boolean>): void => {
  const vocabulary = moriartyHierarchy
  registerUniversalParameterVocabulary(vocabulary)
  vocabulary.registerParameter({ name: "url", type: "string", description: "A URL to open in a native integrated browser tab.", constraints: "An absolute http(s), file or data URL." })
  vocabulary.registerParameter({ name: "tabId", type: "string", description: "A Moriarty-issued browser tab id (bt-n) from browser.list()." })
  vocabulary.registerParameter({ name: "pageId", type: "string", description: "An explicit native LM-tool page id, used only when tab identity cannot be established by handle." })
  vocabulary.registerParameter({ name: "waitMs", type: "integer", description: "Milliseconds to wait after a refresh for the page to settle.", constraints: "A non-negative integer; bounded by the host's own limit." })
  vocabulary.registerNamespace({
    name: "browser",
    purpose: "Operate the native integrated browser tabs of the current editor window, including tabs the user opened and authenticated manually.",
    manual: "Use browser.list(), browser.open(), browser.refresh(), browser.screenshot() and browser.close(). Call browser.query(), browser.grep() and browser.man() for discovery.",
    methods: [
      { name: "list", purpose: "Discover the native browser tabs of this window, including manually opened ones.", parameters: [], resultType: "browser_tabs", manual: "browser.list() returns Moriarty-issued tab ids stable across navigation and refresh." },
      { name: "open", purpose: "Open a URL in a new native browser tab without replacing an existing one.", parameters: [{ name: "url", optional: false }], resultType: "browser_tab", manual: "browser.open({\"url\":\"https://…\"}) opens a new tab; it never displaces a user-owned tab." },
      { name: "refresh", purpose: "Reload a specifically identified browser tab through its CDP session.", parameters: [{ name: "tabId", optional: false }, { name: "waitMs", optional: true, type: "integer" }], resultType: "browser_refresh", manual: "browser.refresh({\"tabId\":\"bt-1\"}) reloads exactly that tab; the reload command path is unverified and unused." },
      { name: "screenshot", purpose: "Capture the rendered viewport of one specifically identified browser tab as image evidence.", parameters: [{ name: "tabId", optional: false }, { name: "pageId", optional: true }], resultType: "browser_image", manual: "browser.screenshot({\"tabId\":\"bt-1\"}) captures the viewport; the image travels as an image part, never as base64 text." },
      { name: "close", purpose: "Close exactly one identified browser tab.", parameters: [{ name: "tabId", optional: false }], resultType: "browser_close", manual: "browser.close({\"tabId\":\"bt-1\"}) closes the exact tab handle." },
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
    query: async (args) => moriartyHierarchy.query("browser", typeof args.pattern === "string" ? args.pattern : undefined),
    grep: async (args) => moriartyHierarchy.grep("browser", typeof args.pattern === "string" ? args.pattern : ""),
    man: async (args) => moriartyHierarchy.man(typeof args.address === "string" ? args.address : "browser")
  })
  vocabulary.registerResult({ type: "browser_tabs", fields: ["tabs"], operations: ["query", "grep", "man"], manual: "The window's browser tabs with Moriarty-issued ids." })
  vocabulary.registerResult({ type: "browser_tab", fields: ["id", "url", "title", "mode"], operations: ["query", "grep", "man"], manual: "One opened browser tab." })
  vocabulary.registerResult({ type: "browser_refresh", fields: ["id", "url", "mode", "settledMs", "responded"], operations: ["query", "grep", "man"], manual: "One reloaded browser tab." })
  vocabulary.registerResult({ type: "browser_image", fields: ["contentHash", "byteLength", "mimeType", "mode", "tabId", "url"], operations: ["query", "grep", "man"], manual: "One captured viewport image, addressed by content hash; the bytes travel as an image part." })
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
      note: "The image was captured and travels as an image part beside this result, never as base64 text."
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
      if (operation === "query" || operation === "grep" || operation === "man") {
        const result = operation === "query" ? moriartyHierarchy.query("browser", firstText(raw, ["pattern"]))
          : operation === "grep" ? moriartyHierarchy.grep("browser", firstText(raw, ["pattern"]) ?? "")
            : moriartyHierarchy.man(firstText(raw, ["address"]) ?? "browser")
        return envelope(result.result, "hierarchical_discovery", `browser · ${operation}`)
      }
      return jsonError("UNKNOWN_METHOD", `Unknown browser operation ${operation}`, "Use browser.list(), browser.open(), browser.refresh(), browser.screenshot(), browser.close(), browser.query(), browser.grep() or browser.man().", "malformed_arguments")
    } catch (error) {
      return failureOf(error)
    }
  }

  return {
    name: "browser",
    description: "Operate the native integrated browser tabs of this editor window: discover tabs the user opened and authenticated, open, refresh, screenshot and close specifically identified tabs. Use browser.list(), browser.open({\"url\":…}), browser.refresh({\"tabId\":…}), browser.screenshot({\"tabId\":…}), browser.close({\"tabId\":…}), or dotted hierarchical expressions.",
    guidance: "Use browser.list() first to discover tab ids. Screenshots return image evidence as an image part with a content hash, never as base64 text. open/refresh/close are mutations and require approval.",
    parameters: [
      { name: "operation", description: "One of list, open, refresh, screenshot, close, query, grep, man.", type: "string", optional: true },
      { name: "url", description: "The URL browser.open opens in a new native tab.", type: "string", optional: true },
      { name: "tabId", description: "A Moriarty-issued tab id from browser.list().", type: "string", optional: true },
      { name: "pageId", description: "An explicit native LM-tool page id for screenshot when handle identity is unavailable.", type: "string", optional: true },
      { name: "waitMs", description: "Milliseconds to wait after refresh for the page to settle.", type: "integer", optional: true },
      { name: "expression", description: "A safe dotted hierarchical invocation, for example browser.list() or browser.screenshot({\"tabId\":\"bt-1\"}).", type: "string", optional: true }
    ],
    schema: {
      type: "object",
      properties: {
        operation: { type: "string", description: "list | open | refresh | screenshot | close | query | grep | man" },
        url: { type: "string", description: "Absolute URL for browser.open." },
        tabId: { type: "string", description: "Moriarty-issued browser tab id from browser.list()." },
        pageId: { type: "string", description: "Explicit LM-tool page id for screenshot." },
        waitMs: { type: "integer", description: "Settle wait after refresh, in milliseconds." },
        expression: { type: "string", description: "A registered dotted invocation expression." }
      }
    },
    readOnly: false,
    readOnlyFor: (args) => {
      const operation = typeof args.operation === "string" ? args.operation : undefined
      return operation !== undefined ? READ_METHODS.has(operation) : false
    },
    ownContract: true,
    run
  }
}