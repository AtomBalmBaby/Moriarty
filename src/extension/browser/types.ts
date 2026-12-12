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