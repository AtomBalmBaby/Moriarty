# Moriarty Native Integrated Browser: Background Rendering Feasibility (Stage 4 investigation)

> **Document role:** Historical feasibility investigation. It does not establish a permanent
> Browser public contract or domain specification.

**Status: investigation only. Nothing here is implemented.** The initial adapter deliberately
does not use any of these capabilities; this document records what is known, what is
unproven, and how the architecture already permits each to be added later without rework.

Design references: `docs/Moriarty_Native_Integrated_Browser_Feasibility.md` (§2 architecture),
`src/extension/browser/adapter.ts`, `src/extension/browser/types.ts`.

---

## 1. The distinction that matters

Two different things are easily confused:

| Surface | What it is | Rendering state |
|---|---|---|
| **Inactive editor tab** | A browser tab that exists in the window but is not the active editor tab (another tab or the browser view group is focused). Its `WebContentsView` is still laid out; Chromium keeps compositing it, possibly throttled. | Usually captureable; frames may be stale if throttled. |
| **Offscreen / background rendering surface** | A tab opened with `background: true` (proposed `BrowserTabShowOptions.background`) or otherwise not laid out in the visible editor area. The `WebContentsView` exists in the main process but may not be attached to a visible surface. | Unproven. Chromium can drive background targets over CDP, but compositing of an unattached surface is the open question. |

The proposed API's `background` option and `window.browserTabs` enumerating **all** tabs
(visible or not) mean Moriarty can hold handles to offscreen surfaces without revealing
them — whether capture of such a surface returns fresh pixels is a runtime probe item.

## 2. Mechanisms available later (all through the existing CDP hook)

The adapter's per-tab `startCDPSession()` is the single architectural hook that permits
every deferred capability without new infrastructure:

- **Virtual viewport dimensions.** CDP `Emulation.setDeviceMetricsOverride({ width, height, deviceScaleFactor, mobile })`
  gives a tab an independent virtual viewport regardless of the editor's visible area.
  Reliable 1920×1080 and 1080×1920 capture is then a matter of setting metrics, waiting
  for layout (`Page.loadEventFramed`/bounded wait), and capturing. Unprobed at runtime.
- **Device pixel ratio and orientation.** `deviceScaleFactor` in the same override;
  orientation is a device-metrics concern (`Emulation.setDeviceMetricsOverride` plus
  `Page.captureScreenshot` clip/transform). Unprobed.
- **Screenshot without revealing or focusing the tab.** If the hidden surface composites,
  `Page.captureScreenshot` on the hidden tab's session captures it directly. If it does
  not, the fallback is a bounded reveal (open in foreground, capture, restore) — which the
  current adapter's `preserveFocus`/`background` options already model. Unprobed either way.
- **Full-page capture.** `Page.captureScreenshot({ captureBeyondViewport: true })` — the
  feasibility report already notes viewport-first scope; full-page is a later leaf.
- **Element bounds.** `DOM.getBoxModel`/`Page.captureScreenshot({ clip })` — the reference
  projects (Nagell `captureElement.ts`, thimo) demonstrate this over CDP.

## 3. Authentication sharing between browser surfaces

- All native integrated browser tabs of one window share the editor's Chromium session:
  cookies, logins and tokens live in the host profile, so a tab opened by Moriarty and a
  tab opened by the user authenticate identically. **No credential handling is involved or
  permitted** — this is a property of the host session, not something Moriarty manages.
- The legacy Simple Browser webview (`simpleBrowser.view`) is a **different** surface with
  its own webview-scoped storage; it does not share the integrated browser's session. Any
  future capability that needs the user's authenticated session must use the integrated
  browser, never the webview.
- Cross-window sharing is not a browser concern: each window has its own extension host
  and its own browser view group. The adapter is window-scoped by construction.

## 4. Resource limits and disposal

- CDP sessions are per-operation in the current adapter (opened, used, closed). Background
  work that keeps a session open across operations must bound session count and close on
  tab close (`onDidCloseBrowserTab` already provides the signal).
- Hidden/background tabs keep their `WebContentsView` alive in the main process: memory and
  compositor cost persist until the tab is closed. A future background-capture stage should
  cap concurrent background tabs and close them when done.
- Image bounds: the adapter already refuses captures above `maxImageBytes` (4 MiB default)
  rather than shrinking them; 1920×1080 JPEG/PNG viewport captures typically stay under it,
  but device-scale-factor 2 doubles pixel area — the bound must be checked per capture, which
  the adapter does.

## 5. What the architecture already permits (no rework needed later)

1. **Operation family leaves:** the `browser` hierarchical namespace accepts new methods
   (`browser.emulate`, `browser.captureFull`, …) through `registerMethod`/`registerNamespace`
   without changing the public tool identity or the dispatch path.
2. **CDP hook:** `BrowserTabLike.startCDPSession?()` is already optional in the adapter's
   types; every deferred capability is a CDP message, and the adapter's `sendCdp` correlation
   and timeout discipline extend directly.
3. **Capability discovery:** `BrowserCapabilities` is probed at construction; new surfaces
   add probe entries and degrade gracefully where absent (VSCodium's version lag makes this
   mandatory, not optional).
4. **Image evidence:** captured bytes already flow as `BrowserImage` → `ToolResult.images` →
   image parts; a background-capture stage changes only the capture source, not the transport.
5. **Identity:** Moriarty-issued ids bound to native handles remain valid for hidden tabs;
   no URL-based correlation is introduced by any of these capabilities.

## 6. Unprobed items (runtime probe backlog, bounded)

1. Whether `Page.captureScreenshot` returns fresh pixels for a `background: true` tab that
   was never revealed.
2. Whether `Emulation.setDeviceMetricsOverride` on a hidden tab yields a correctly laid-out
   1920×1080 / 1080×1920 capture, and at what device pixel ratio.
3. Compositor throttling behaviour for inactive (but laid-out) tabs over long waits.
4. Session lifetime: does the host invalidate a CDP session when a tab is hidden or closed?
5. Memory/composition cost of keeping N background tabs open, and the host's own disposal.

Each is probeable with the same disposable harness used for Stage 1 (scratch user-data,
harmless local page, bounded timeouts, quit after recording). None is required by the
initial implementation, and none is implemented here.