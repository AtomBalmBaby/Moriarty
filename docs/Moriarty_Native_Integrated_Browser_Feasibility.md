# Moriarty Native Integrated Browser Capability Investigation (Priority 0)

> **Document role:** Historical feasibility investigation and implementation evidence. It does
> not establish a permanent Browser public hierarchy or tool inventory. Any retained Browser
> requirements must live in an applicable domain document and the framework reference.

**Status: investigation and feasibility assessment only. No production implementation.**
Prepared for maintainer review. Design principle: **the best browser session is the one the user has already opened, authenticated and confirmed works.**

---

## 1. Scope and verdict (summary)

Moriarty can operate on the **native integrated browser** of both installed editors — existing, manually opened, already-authenticated browser tabs — **without** creating another browser instance, duplicating credentials, running a separate browser server, or depending on any external browser automation service.

The least invasive viable approach is:

1. The **proposed `browser` extension API** (`enabledApiProposals: ["browser"]`) for tab discovery, opening, closing and identity (`window.browserTabs`, `window.openBrowserTab`, `BrowserTab.close()`).
2. The **native language-model browser tools** (`vscode.lm.tools` / `vscode.lm.invokeTool`) for screenshots — `screenshot_page` returns **JPEG image bytes directly to the extension** as a `LanguageModelDataPart`.
3. Delivery of captured bytes through Moriarty's **existing `image_url` multimodal pipeline** (`ImageAttachment` → `message.images` → provider adapters). No new transport pipeline.

All five requested operations (`browser.list`, `browser.open`, `browser.refresh`, `browser.screenshot`, `browser.close`) are feasible on both installed distributions. Runtime behavior has **not** been probed in this environment (see §7 for the bounded probe plan); existence of every API surface is proven from the installed product bundles.

---

## 2. Host capability investigation

### 2.1 Installed versions (observed)

| Product | Version | Commit | Install path |
|---|---|---|---|
| VS Code (Microsoft) | **1.149.0** | `fd90a6deb021003d28f232fd2199a70348aa3d28` | `/usr/share/code` |
| VSCodium | **1.143.17232** | `c072cf642cbbadabefa22f39c58cc902a8b7427f` | `/usr/share/codium` |

Observed via `code --version` and `codium --version` on this machine. Node v24.22.3 present.

### 2.2 Native integrated browser architecture

From DeepWiki analysis of `microsoft/vscode` (corroborated by the installed bundles below):

- The integrated browser is **`browserView`**, backed by Electron's native **`WebContentsView`**. The **main process owns the native Chromium page**; the renderer workbench holds a model/proxy over IPC. This is a real embedded browser, not a webview iframe.
- The **older Simple Browser** is an iframe-in-a-webview implementation (bundled extension `simple-browser` v10.0.0, webview type `simpleBrowser.view`). It is distinct from the integrated browser. In current VS Code, Simple Browser's localhost-link opener delegates to the integrated browser's open command when available.
- Browser tab lifecycle events flow from main → extension host (`$onDidOpenBrowserTab`, `$onDidCloseBrowserTab`, `$onDidChangeActiveBrowserTab`, `$onDidChangeBrowserTabState`), confirmed verbatim in the installed `/usr/share/code/resources/app/out/vs/workbench/api/node/extensionHostProcess.js`.

### 2.3 Registered browser commands (proven in both installed bundles)

The workbench bundle contains the command enum `Xv = "workbench.action.browser"` with these command IDs (extracted from `workbench.desktop.main.js` of VS Code 1.149; the same enum structure exists in the VSCodium 1.143 bundle):

- `workbench.action.browser.open`, `.openFile`, `.newTab`, `.duplicateTab`, `.quickOpen`, `.openOrList`, `.closeAll`, `.closeAllInGroup`, `.goBack`, `.goForward`, `.reload`, `.hardReload`, `.focusUrlInput`, `.openExternal`, `.openSettings`
- `.toggleFavorite`, `.showHistory`, `.managePermissions`
- `.addElementToChat`, `.addElementCommentToChat`, `.addConsoleLogsToChat`, `.addScreenshotToChat`, `.addAreaScreenshotToChat`, `.addFullPageScreenshotToChat`
- `.toggleDevTools`, `.clearGlobalStorage`, `.clearWorkspaceStorage`, `.clearEphemeralStorage`, `.clearAgentStorage`
- `.showFind`, `.hideFind`, `.findNext`, `.findPrevious`
- `.zoomIn`, `.zoomOut`, `.resetZoom`, `.setUserAgent`, `.toggleDeviceEmulation`, `.toggleMobileEmulation`, `.pickDevicePreset`, `.resetEmulation`, `.stopElementSelection`

**Caveat:** command argument/return contracts are not visible from the minified bundle. `executeCommand("workbench.action.browser.reload", …)` arguments are **unverified**; the proposed API and LM tools are the better-supported surfaces (below). Commands returning nothing usable means extensions cannot receive screenshot bytes via `executeCommand`.

### 2.4 Proposed `browser` extension API (proven in the installed extension host)

`extensionHostProcess.js` of VS Code 1.149 contains the implementation, gated by `checkProposedApiEnabled(extension, "browser")` (the proposed-API id `"browser"` appears in the API list). The public shape (from the upstream proposed typing, mirrored in `thimo/vscode-integrated-browser-mcp/src/typings/vscode.proposed.browser.d.ts`, tracked by microsoft/vscode issue #300319):

```ts
export interface BrowserTab {
  readonly url: string;        // current URL
  readonly title: string;      // current page title
  readonly icon: IconPath;     // favicon or default globe
  startCDPSession(): Thenable<BrowserCDPSession>; // CDP channel to this tab
  close(): Thenable<void>;
}

export interface BrowserCDPSession {
  readonly onDidReceiveMessage: Event<unknown>;
  readonly onDidClose: Event<void>;
  sendMessage(message: unknown): Thenable<void>;
  close(): Thenable<void>;
}

export interface BrowserTabShowOptions {
  viewColumn?: ViewColumn;     // default ViewColumn.Active
  preserveFocus?: boolean;     // do not take focus
  background?: boolean;        // open in the background
}

export namespace window {
  const browserTabs: readonly BrowserTab[];            // ALL open tabs, incl. manually opened ones
  const onDidOpenBrowserTab: Event<BrowserTab>;
  const onDidCloseBrowserTab: Event<BrowserTab>;
  const activeBrowserTab: BrowserTab | undefined;
  const onDidChangeActiveBrowserTab: Event<BrowserTab | undefined>;
  const onDidChangeBrowserTabState: Event<BrowserTab>; // url/title/icon changes
  function openBrowserTab(url: string, options?: BrowserTabShowOptions): Thenable<BrowserTab>;
}
```

Enablement: `"enabledApiProposals": ["browser"]` in the extension manifest. Both reference extensions do exactly this. The internal protocol DTO (`BrowserTabDto`) carries `{ id, url, title, favicon? }` — a stable **id exists internally**, but the public proposed typing does **not expose it** (identity caveat, §4).

### 2.5 Native language-model browser tools (proven in both installed bundles)

The workbench bundles register browser tools visible through `vscode.lm.tools` and callable via `vscode.lm.invokeTool`. Tool IDs found in the installed VS Code 1.149 bundle:

- `list_browser_pages` — "Lists the browser pages t…" (discovery, with page ids)
- `open_browser_page` — opens/navigates a page; result text contains `Page ID: <uuid>`
- `screenshot_page` — screenshot tool; also `screenshot_path`/`screenshot_slice`-adjacent tokens

The full native tool set mapped by the Nagell reference project (`src/browserBridge.ts`): `open_browser_page`, `read_page`, `screenshot_page`, `navigate_page`, `click_element`, `type_in_page`, `hover_element`, `drag_element`, `handle_dialog`, `run_playwright_code`. **There is no dedicated close-page LM tool** — closing goes through `BrowserTab.close()` (proposed API) or `run_playwright_code`.

Key facts (DeepWiki, corroborated by Nagell's integration tests):

- `ScreenshotBrowserTool` checks the page exists and is shared, optionally resolves an element's bounds with Playwright, then calls `browserViewModel.captureScreenshot({ pageRect: bounds })` and returns the screenshot as a **`LanguageModelDataPart` with MIME type `image/jpeg` and the screenshot bytes**. **An extension calling `vscode.lm.invokeTool("screenshot_page", …)` therefore receives image bytes directly.** Nagell's tier-C integration test asserts `screenshot_page returns a JPEG image`.
- Enablement setting: **`workbench.browser.enableChatTools`** — observed **default `true`** in the installed 1.149 bundle (`"workbench.browser.enableChatTools": {type:"boolean",default:!0,…}`), present with the same default machinery in VSCodium 1.143.
- **`workbench.browser.experimentalUserTools.enabled`** — default `false`, experimental, startup-mode; gates the extra "Add … Screenshot to Chat (Experimental)" commands.
- Related settings observed in both bundles: `workbench.browser.newTabPlacement`, `pageZoom`, `openLocalhostLinks`, `autoReloadOnFileChange`, `toggleAutoReload`, `showInTitleBar`, `favorites`, `maxHistoryEntries`, `searchEngine`, `userAgent`, `sendElementsToChat.attachImages`, `enableRemoteProxy`, `dataStorage`, `dimOnOverlay`, `reloadMenu`, `linkOpenedHintDismissed`.
- `vscode.lm.invokeTool` called **without a `toolInvocationToken`** triggers user-consent dialogs on first use (documented by Nagell: "Consent dialogs will appear on first tool use"). With a proper invocation token from a chat participant, consent follows the normal chat-tool approval flow.

### 2.6 Native screenshot functionality and image bytes

- **Screenshot acquisition is native** (`captureScreenshot`, `screenshotToolService`, `appWindowScreenshotService`, `onDidRequestScreenshot`, `hideToolbarInScreenshots`, `delayedScreenshotPending` tokens in the bundle). Viewport capture is the default; full-page and area variants exist (`addFullPageScreenshotToChat`, `addAreaScreenshotToChat`, `screenshot_path`).
- **Image bytes to an extension:** yes — via `vscode.lm.invokeTool("screenshot_page")` → `LanguageModelDataPart` (`image/jpeg`). The `workbench.action.browser.add*ScreenshotToChat` commands attach screenshots to the **chat UI**, not to extensions, and return nothing usable via `executeCommand`.
- **Viewport without editor chrome:** the capture targets the page's own `WebContentsView` (`pageRect` bounds), i.e. rendered page content, not editor chrome.
- **Authenticated rendered content:** the integrated browser is the user's actual Chromium session inside the editor; screenshots capture whatever the page renders for that session.
- **Inactive/hidden tabs:** unproven runtime behavior. Chromium can drive background targets via CDP, but compositing of a hidden `WebContentsView` may be throttled; the thimo project notes screenshots "capture the composited output," which can be stale for fully hidden tabs. Mitigation: briefly reveal the tab (or use `preserveFocus` semantics carefully) before capture.
- **Image format/dimensions:** JPEG via the LM tool; PNG when captured through a CDP `Page.captureScreenshot` (thimo decodes Chromium's PNG output with a size sanity cap). Dimensions follow the browser viewport size (`browser.pageZoom` / viewport settings affect layout and capture).

### 2.7 VSCodium vs Microsoft VS Code differences

- **Both installed products contain the full integrated browser**: identical `workbench.action.browser.*` command enum, identical LM tool ids (`list_browser_pages`, `open_browser_page`, `screenshot_page`), identical `workbench.browser.*` settings including `enableChatTools` (default true) and `experimentalUserTools.enabled`, and the proposed `browser` API in the extension host.
- **No Copilot dependency** for the browser itself: the integrated browser, its commands, settings and LM tools are upstream VS Code code present in VSCodium. The `addElementToChat`-style commands are UI conveniences, not requirements.
- **Version lag:** VSCodium is at 1.143.17232 vs VS Code 1.149.0. The surfaces investigated exist in both, but future proposed-API shape changes may reach Microsoft's build first. Moriarty must capability-detect at runtime rather than assume.
- **`vscode.lm` availability:** the LM tool surface requires the window's chat/language-model feature to be active. In VSCodium, any provider that registers chat models makes `vscode.lm.tools` work; Moriarty's own gateway/provider stack satisfies this when a chat model is configured.

### 2.8 Simple Browser vs native integrated browser (distinction)

| | Simple Browser (legacy) | Native integrated browser |
|---|---|---|
| Implementation | iframe inside a webview (`simpleBrowser.view`) | Electron `WebContentsView`, main-process-owned page |
| Bundled extension | `simple-browser` v10.0.0 (both products), proposed `externalUriOpener` only | built-in workbench contribution |
| Command | `simpleBrowser.open` (registered by the localhost-link opener contribution) | `workbench.action.browser.*` family |
| Tab discovery | `vscode.window.tabGroups` + `TabInputWebview` with `viewType === "simpleBrowser.view"` | `window.browserTabs` (proposed) / `list_browser_pages` LM tool |
| Session/credentials | webview-scoped, weak isolation | real Chromium session with user authentication |

Nagell's `enumerateVisibleBrowserTabs()` shows the legacy discovery pattern (tabGroups + `simpleBrowser.view`). **Moriarty should target the native integrated browser** (`window.browserTabs`), with the legacy pattern only as a fallback discovery channel.

---

## 3. Existing implementation references

### 3.1 Nagell/vscode-integrated-browser-mcp (cloned and read)

- Declares `"enabledApiProposals": ["browser"]`.
- **Primary path:** proposed `window.browserTabs` + a CDP manager that tracks tabs (`cdp/cdpManager.ts`, `cdp/cdpSession.ts`, `cdp/captureElement.ts`).
- **Fallback path:** when `window.browserTabs` is undefined, it calls native LM tools through `vscode.lm.invokeTool(toolId, { input, toolInvocationToken: undefined })` — mapping its MCP tool names to native ids (`screenshotPage: "screenshot_page"`, `openBrowserPage: "open_browser_page"`, …). Consent dialogs appear on first use.
- **Page identity:** parses `Page ID: <uuid>` (or the bracketed-id "already open" format) out of `open_browser_page` result text; matches opened tabs against `window.browserTabs` by normalized URL, taking the **last** match (forceNew pushes to the end of the array).
- **Screenshots:** `screenshot_page` result parts converted to `{type:"image", data: base64, mimeType}`; integration test asserts JPEG output; schema includes `fullPage` and `waitMs` fields.
- **Closing:** no dedicated LM tool; uses `run_playwright_code` or the proposed API.
- **Simple Browser interop:** enumerates legacy `simpleBrowser.view` webview tabs via `tabGroups`.

### 3.2 thimo/vscode-integrated-browser-mcp (cloned and read)

- Declares `"enabledApiProposals": ["browser"]` and ships the proposed `browser` typing (`src/typings/vscode.proposed.browser.d.ts`) — the source of the API shape in §2.4.
- **Discovery:** `vscode.window.browserTabs` directly (`extension.ts:113`), plus `hasProposedBrowserApi()` / `openBrowserTabCount()` capability checks.
- **Opening:** `vscode.window.openBrowserTab("about:blank", …)` then navigates; consent management distinguishes existing vs new tabs (`allowsAllExistingTabs`, withheld tab count).
- **Screenshots:** via **CDP** (`BrowserTab.startCDPSession()`), Chromium's `Page.captureScreenshot` output, decoded/validated as PNG with a sanity size cap (`src/png.ts`); served over its own HTTP bridge (`/screenshot`, `/screenshot-slice`) — the HTTP/MCP layer is infrastructure we are **not** adopting.
- **API transport semantics (verified against the clone):** `BrowserTab.startCDPSession()` is a multiplexed stream at the browser/root level; page-scoped commands require `Target.attachToBrowserTarget` → `Target.getTargets` → `Target.attachToTarget` with `flatten: true` to obtain a page-specific session id, and every `Page.*` envelope must carry it (`src/cdp-tab.ts`, `establishPageSession`/`send`). Page verbs sent to the root session answer -32601 — the observed failure was misrouting, not proven absence of capture support.
- Notes that VS Code ships browser tools of its own (open/read/screenshot/click/type/…) in `vscode.lm.tools` (`src/lm-tools.ts`).

### 3.3 microsoft/vscode `.github/skills/integrated-browser/SKILL.md`

**Not retrieved in this session:** `raw.githubusercontent.com` rate-limited (HTTP 429) twice, and a blobless sparse clone of `microsoft/vscode` exceeded the bounded execution window. DeepWiki's analysis of the same area establishes: the skill guides Copilot-style agents to the integrated browser's tools; the browser tool contribution imports open, list and screenshot tool implementations; `open_browser_page` is found in `vscode.lm.tools` and invoked with `vscode.lm.invokeTool` in the browser tool tests; `ScreenshotBrowserTool` returns `image/jpeg` bytes. **Action for the maintainer:** fetch the SKILL.md once rate-limiting clears and reconcile it with §2.5; it is documentation of the same surfaces, not a new API.

### 3.4 Tradeoffs: proposed API vs internal commands vs native LM tools

| Surface | Stability | What it gives | Risk |
|---|---|---|---|
| Proposed `browser` API | Proposed — may change shape between releases | Tab list incl. manual tabs, open/close, CDP session, state events | Not stable; needs `enabledApiProposals`; no public tab `id` in the typing |
| `workbench.action.browser.*` commands | Internal, undocumented contracts | open/reload/close-all/navigation | Arguments/returns unverified; no byte-return path; can change silently |
| Native LM tools (`vscode.lm.tools`/`invokeTool`) | Semi-stable, tested by reference projects | list/open/screenshot with **jpeg bytes**, page ids | Consent dialogs without invocation token; requires chat feature active; `enableChatTools` setting |

**Recommendation:** proposed API for identity/lifecycle + native LM tools for screenshots, with capability detection and graceful degradation (Nagell's dual-path pattern). Commands only as a last-resort fallback.

---

## 4. Feasibility of the five operations

| Operation | Mechanism | Feasibility | Identity/targeting notes |
|---|---|---|---|
| `browser.list` | `window.browserTabs` (proposed); `list_browser_pages` LM tool as corroboration | **Feasible — API existence proven** | Includes tabs opened manually before any Moriarty call. Legacy `simpleBrowser.view` tabs via `tabGroups` as fallback channel. |
| `browser.open` | `window.openBrowserTab(url, { viewColumn, preserveFocus, background })` → returns the `BrowserTab`; fallback `open_browser_page` LM tool / `workbench.action.browser.open` command | **Feasible** | Creates a **new** tab; `newTabPlacement` setting governs placement; `preserveFocus`/`background` avoid stealing focus and avoid displacing user-owned tabs. |
| `browser.refresh` | Commands `workbench.action.browser.reload` / `.hardReload` (arguments unverified); proposed API has **no** reload method → use `BrowserTab.startCDPSession()` + CDP `Page.reload`/`Page.navigate` to the same URL | **Feasible with caveats** | CDP path is proven by thimo's usage pattern; command path unverified at runtime. |
| `browser.screenshot` | `vscode.lm.invokeTool("screenshot_page", { pageId, … })` → `LanguageModelDataPart` `image/jpeg` bytes; alternative CDP `Page.captureScreenshot` → PNG | **Feasible — byte return proven by reference tests** | Viewport by default; `fullPage`/`waitMs` schema fields exist (Nagell). Page readiness after refresh: `waitMs` parameter / bounded wait before capture. |
| `browser.close` | `BrowserTab.close()` (proposed); `closeAll`/`closeAllInGroup` commands exist; no single-close LM tool | **Feasible** | Close the exact tab object; `onDidCloseBrowserTab` confirms. |

### Tab identity requirements (task §3)

- **Unambiguous identity across navigation/refresh:** the proposed typing exposes no public `id` string (the internal `BrowserTabDto` has one). Identity must therefore be the **`BrowserTab` object handle** held by Moriarty, corroborated by `url`/`title` state events (`onDidChangeBrowserTabState`) and, where available, the LM tools' `Page ID: <uuid>` values. The object survives navigation (state updates fire on the same instance); it is invalidated only by `onDidCloseBrowserTab`.
- **Do not rely exclusively on focus/title/URL:** duplicate URLs are disambiguated by holding distinct `BrowserTab` references (and Nagell's "last match after forceNew" lesson); multiple editor groups and background/hidden tabs are covered by `browserTabs` enumerating **all** tabs of the window, not just visible/active ones.
- **Manually closed tabs:** `onDidCloseBrowserTab` removes them from Moriarty's registry; operations on a stale handle fail cleanly.
- **Multiple independent VS Code windows:** the extension host is **per window**; `window.browserTabs` is window-scoped. Moriarty's browser adapter is necessarily **current-window scoped** — which matches the task's requirement ("scoped to the current editor window and explicitly authorized tabs"). Cross-window control would need the gateway/protocol layer, out of initial scope.
- **Opening must not replace a user-owned tab:** `openBrowserTab` creates a new tab; verify at runtime that an existing tab with the same URL is not reused/replaced (probe item).

### Authentication and session preservation (task §4)

- The integrated browser **is** the user's Chromium session inside the editor: cookies, logins and tokens live in the host's profile. Moriarty **must not** extract, duplicate, export or manage credentials — none of the investigated surfaces require it. The workflow (user opens dashboard → authenticates → Moriarty discovers tab → deploys → refreshes → captures → delivers image) maps 1:1 onto `browser.list` → `browser.refresh` → `browser.screenshot`.
- Host authorization: `enableChatTools` setting and per-tool consent (LM tools without an invocation token prompt on first use). Moriarty's existing tool-approval architecture must gate `browser.open`/`refresh`/`close` as mutations and `browser.list`/`screenshot` as reads, consistent with current ask/allow policies.

---

## 5. Screenshot and multimodal integration (task §5)

### Existing Moriarty pipeline (proven from source)

1. `src/common/types.ts:44` — `ImageAttachment { data: string; type: string; id?: string }`; `ChatCompletionMessage.images?: ImageAttachment[] | string[]` (line 67).
2. Webview composer attaches images (`src/webview/chat.tsx` `imagesRef` → `images` on the message).
3. `src/extension/chat/turn.ts:96-115` — `toApiMessage` maps `message.images` to OpenAI-style parts: `{ type: "image_url", image_url: { url: img.data } }` alongside the text part.
4. Provider adapters serialize them: `src/extension/inference/adapters/responses-input.ts` converts `image_url` parts to `input_image` for the Responses API; `src/extension/inference/adapters/fluency.ts` keeps parts for SDKs that accept images.
5. **Gap to note:** MCP tool results currently **drop image parts** to a `"[image]"` placeholder (`src/extension/tools/mcp.ts:117`, `mcp/http.ts:121`, `mcp/stdio.ts:230`). Native tool results are text notes. So screenshot bytes must enter through the **`message.images` channel**, not through tool-result text.

### Integration point for captured browser images

**Recommended (least invasive, no new pipeline):** the browser adapter's `browser.screenshot` returns JPEG bytes; the agent turn attaches them as ordinary `ImageAttachment`s (`{ data: "data:image/jpeg;base64,…", type: "image/jpeg" }`) on the next user/context turn via the existing `images` field. They then flow through steps 3–4 above to the configured multimodal model (Qwen4's vision projector through the configured provider). This is exactly the path user-attached images already take.

**Future option:** extend native tool-result handling to carry image parts (replacing the MCP `"[image]"` drop) — a stage-2+ enhancement, not required initially.

### Capture details to verify at runtime (probe items)

- Native format (JPEG via LM tool vs PNG via CDP) and dimensions (viewport size).
- Viewport capture excludes editor chrome (expected: yes, page-scoped `pageRect`).
- Authenticated rendered content (expected: yes — same session).
- Inactive/hidden tab capture fidelity (risk: throttled compositing; thimo's "composited output" note).
- Page readiness after refresh (`waitMs` / bounded wait; reload + wait + capture ordering).
- Image size/resource constraints: base64 inflation vs `twinny.chatToolsMaxResultChars` and context budget; evidence retention via the existing evidence store (`docs/evidence-storage-config.md`; `query_evidence` payloads) for retrieval.
- **Acquisition vs delivery must be distinguished:** a successful `screenshot_page` invocation (bytes received) is not proof the model saw the image; the probe must confirm the provider request actually carried the `image_url` part and the vision model responded to it.

---

## 6. Capability matrix (installed versions)

| Capability | VS Code 1.149.0 | VSCodium 1.143.17232 | Evidence |
|---|---|---|---|
| Native integrated browser (`WebContentsView`) | Present | Present | Bundle tokens `integratedBrowser`, `BrowserTab`, `browserView` contribs |
| `workbench.action.browser.*` commands (open/reload/closeAll/…) | Present | Present | Command enum extracted from both bundles |
| Proposed `browser` API (`browserTabs`, `openBrowserTab`, `BrowserTab.close`, CDP session) | Present, gated by `enabledApiProposals:["browser"]` | Present (same extension-host implementation) | `extensionHostProcess.js` grep; both reference extensions declare the proposal |
| LM tools `list_browser_pages`, `open_browser_page`, `screenshot_page` | Present | Present | Tool-id strings in both bundles |
| `workbench.browser.enableChatTools` (default true) | Present | Present | Setting registration in both bundles |
| `workbench.browser.experimentalUserTools.enabled` (default false) | Present | Present | Setting registration in both bundles |
| Screenshot bytes to extension (`LanguageModelDataPart` jpeg) | Via `invokeTool("screenshot_page")` | Same | DeepWiki + Nagell integration test |
| Simple Browser legacy (`simpleBrowser.view`, `simpleBrowser.open`) | Present (ext v10.0.0) | Present (ext v10.0.0) | Bundled extension dirs in both products |
| Copilot dependency for browser | **None** | **None** | Upstream code present in VSCodium bundles |

**Proven (static, this machine):** existence of every surface above.
**Unproven (runtime):** actual command arguments/returns; hidden-tab capture fidelity; `openBrowserTab` non-replacement of same-URL tabs; consent-dialog behavior with/without invocation tokens; provider-side image delivery to Qwen4 vision. All are probe items (§7).

---

## 7. Feasibility verification plan (bounded probes — not yet run)

No editor-session probe was run in this environment; the investigation is static plus reference-project evidence. Recommended maintainer-authorized probes, each isolated and resource-bounded:

1. **Probe extension** (temporary, not shipped): declares `enabledApiProposals: ["browser"]`, activates in a scratch VS Code/VSCodium window with a disposable user-data dir.
2. **Harmless test page:** open `data:text/html,…` or a local fixture file — no network, no credentials.
3. Per operation:
   - `browser.list`: assert `window.browserTabs` includes the manually opened test tab; assert legacy `simpleBrowser.view` discovery as fallback.
   - `browser.open`: `openBrowserTab(url, { preserveFocus: true })`; assert a **new** tab object, focus not stolen, existing same-URL tab untouched.
   - `browser.refresh`: `workbench.action.browser.reload` (record actual arguments/return) and CDP `Page.reload` via `startCDPSession()`; record which works.
   - `browser.screenshot`: `invokeTool("screenshot_page", { pageId })`; assert `LanguageModelDataPart` with `image/jpeg` and non-trivial byte length; repeat with the tab **inactive/hidden** to measure fidelity.
   - `browser.close`: `BrowserTab.close()`; assert `onDidCloseBrowserTab` fires and the tab disappears.
4. **Multimodal delivery probe:** attach the captured bytes as an `ImageAttachment` through Moriarty's existing pipeline to the configured vision model; confirm the request carried the `image_url` part and the reply reflects the image (acquisition vs delivery distinction).
5. Constraints: no modification of installed editors, no global enablement of proposed APIs beyond the probe manifest, no shared-setting changes, no consent bypass; authenticated-session check only in a maintainer-authorized tab.

---

## 8. Proposed native Moriarty browser adapter architecture

```
NativeBrowserAdapter (per extension host / window)
├── CapabilityProbe
│   ├── hasProposedBrowserApi(): typeof window.openBrowserTab === "function" && Array.isArray(window.browserTabs)
│   ├── hasLmBrowserTools(): vscode.lm.tools contains screenshot_page / open_browser_page / list_browser_pages
│   └── editorProduct: vscode.version, product name (VS Code vs VSCodium)
├── TabRegistry
│   ├── Map<BrowserTab handle, { pageId?: string, lastUrl, lastTitle, authorized: boolean }>
│   ├── Synced from onDidOpenBrowserTab / onDidCloseBrowserTab / onDidChangeBrowserTabState
│   └── Corroborated by list_browser_pages / open_browser_page "Page ID: <uuid>"
├── Operations (proposed public names)
│   ├── browser.list      → read; window-scoped; includes manual tabs; legacy webview fallback
│   ├── browser.open      → mutation; openBrowserTab(url, {preserveFocus, background}); never replaces user tabs
│   ├── browser.refresh   → mutation; CDP Page.reload/navigate (proven path) or reload command (probe)
│   ├── browser.screenshot→ read; invokeTool("screenshot_page") → ImageAttachment(jpeg) [CDP PNG fallback]
│   └── browser.close     → mutation; BrowserTab.close()
└── Authorization layer
    ├── Existing Moriarty tool-approval architecture: reads auto-eligible, mutations ask per policy
    ├── Window scoping: current extension host only
    └── Explicit tab authorization: allowlist by URL pattern or pinned tab handles; never credentials
```

### Hierarchical tool integration

The five operations register as Moriarty hierarchical tools under a `browser` family (consistent with `moriarty.hierarchicalToolsEnabled` and the existing tool/approval system). Deferred capabilities (DOM inspection, accessibility tree, JS evaluation, mouse/keyboard interaction, form automation, network inspection, browser emulation, automated authentication) slot in later as additional leaves of the same family — the CDP session (`BrowserTab.startCDPSession()`) is the architectural hook that permits them **without being used now**. Both reference projects demonstrate the full deferred surface over CDP; none is required for the initial implementation.

### Compatibility limitations and failure modes

- **Proposed API instability:** shape may change between releases; capability-probe at runtime and degrade to LM-tools-only mode (Nagell's pattern). VSCodium's version lag (1.143 vs 1.149) makes this concrete.
- **No public tab `id`:** identity via object handles + pageId corroboration; stale handles fail cleanly via `onDidCloseBrowserTab`.
- **Consent dialogs:** `invokeTool` without an invocation token prompts on first use; with Moriarty's approval architecture this is expected, not bypassed.
- **Hidden-tab capture:** possible stale/blank frames; mitigation is bounded reveal-before-capture or accepting viewport-only captures of visible tabs.
- **Remote/SSH windows:** extension host location vs browser rendering location is unresolved for remote windows — probe item; initial scope is local windows.
- **Image size:** base64 JPEG of a viewport is typically hundreds of KB; must respect context budget and evidence retention limits; downscale option for very large viewports.
- **`enableChatTools` off:** LM tools unavailable → screenshot operation unavailable; report capability limitation rather than failing silently.
- **Multiple windows:** window-scoped only; no cross-window targeting in initial scope.

---

## 9. Recommended implementation stages

| Stage | Content | Gate |
|---|---|---|
| 0 | Maintainer review of this report; authorize runtime probes (§7) | **This is the stop point** |
| 1 | Capability probe + `browser.list` / `browser.open` / `browser.close` via proposed API; TabRegistry with events | Probe evidence |
| 2 | `browser.screenshot` via native LM tool → `ImageAttachment` → existing `image_url` pipeline → configured vision model; acquisition-vs-delivery distinction | Probe evidence |
| 3 | `browser.refresh` (CDP proven path first; command path only if probe confirms arguments) | Probe evidence |
| 4 | Hierarchical tool registration under the `browser` family + approval/scoping integration | Stage 1–3 complete |
| 5 | Optional: CDP-based enrichment (full-page capture, element bounds), deferred-capability leaves | Post-review |

**Least invasive viable approach:** proposed `browser` API + native LM tools only. No external server, no browser automation dependency, no CDP requirement in the initial path, no credential handling, no new image transport — captured bytes reuse the exact pipeline user-attached images already travel.

---

## 10. Source references

- Installed bundles (observed this machine): `/usr/share/code/resources/app/out/vs/workbench/workbench.desktop.main.js`, `/usr/share/code/resources/app/out/vs/workbench/api/node/extensionHostProcess.js`, `/usr/share/codium/resources/app/out/vs/workbench/workbench.desktop.main.js`, bundled `simple-browser` extension v10.0.0 in both products.
- `Nagell/vscode-integrated-browser-mcp` (cloned, depth 1): `src/browserBridge.ts`, `src/extension.ts`, `src/tools/visual.ts`, `src/cdp/*`, `src/test/integration/tier-c.test.ts`, `src/test/integration/lm-tool-availability.test.ts`.
- `thimo/vscode-integrated-browser-mcp` (cloned, depth 1): `src/typings/vscode.proposed.browser.d.ts`, `src/cdp.ts`, `src/extension.ts`, `src/png.ts`, `src/lm-tools.ts`, `package.json` (`enabledApiProposals: ["browser"]`).
- DeepWiki analysis of `microsoft/vscode` (browserView architecture, `BrowserViewCommandId`, proposed window browser API, `ScreenshotBrowserTool` jpeg return).
- `microsoft/vscode` `.github/skills/integrated-browser/SKILL.md` — **not retrieved** (GitHub rate-limit 429; bounded clone timeout). To be reconciled by the maintainer when accessible.
- Moriarty source: `src/common/types.ts` (ImageAttachment, images), `src/extension/chat/turn.ts` (toApiMessage), `src/extension/inference/adapters/responses-input.ts`, `src/extension/inference/adapters/fluency.ts`, `src/extension/tools/mcp.ts` (image-part drop), `docs/evidence-storage-config.md`.