# Moriarty Native Integrated Browser: Implementation Progress (Priority 0, Stages 1–5)

> **Document role:** Historical implementation and acceptance record. Its measured baseline,
> implementation inventory and verification observations do not establish later public
> hierarchy requirements. The framework reference owns public hierarchy semantics.

Branch: `feature/native-integrated-browser-investigation`. Investigation baseline:
`docs/Moriarty_Native_Integrated_Browser_Feasibility.md` (commit `90841b1e`).
Deferred-surface investigation: `docs/Moriarty_Native_Integrated_Browser_Background_Rendering.md`.

**Status: Stage 1 discovery, Stage 2 adapter, Stage 3 multimodal delivery, the Stage 2 interaction stage
 (mouse, keyboard, scrolling, drag, text and viewport control), the coordinate-correction stage, the
 model-facing information exposure stage, and the Stage 3 geometry-acquisition and structural-interaction
 stage (automatic geometry acquisition with validated metrics and an internal Runtime.evaluate fallback,
 structural inspection with opaque element references, element-relative interaction through the native
 input dispatcher, and bounded console observation) are implemented. The focused browser suite passes
 (58 browser tests) and the bench fixture suite passes (9 tests). Live VSCodium testing confirmed
 authenticated tab discovery, CDP screenshot acquisition, multimodal image delivery, refresh with
 subsequent capture, and browser-driven interaction: a calibration page reported DPR 1.80, all four
 CSS pointer-movement tests produced exact coordinates with zero offset, ARM → EXECUTE completed through
 browser clicks and screenshot inspection alone, and the LCARS Shadow DOM selector was operated at
  DOM-measured coordinates (NORMAL → ECO → INTENSIVE → QUICK → INTENSIVE). The final implementation and
  acceptance closeout (§14) separates traversal depth, work budget and result limit, adds the CDP DOM
  pierce surface and stamped element identity, implements the deterministic calibration method, and
  runtime-verifies coordinate, text, keyboard, drag, hover, viewport and console-exception operation on
  the installed build. The new contracts (pierce, calibration, stamped references) remain simulated-
  protocol verified until the packaged build's installation/reload by the operator. Stage 4 remains
  investigation only. Not merged; stopped for maintainer acceptance.**

---

## 0. What is in the working tree

| Path | Role |
|---|---|
| `src/extension/browser/types.ts` | The host surface contract and the LM-tool text/image parsers. No provider, no Copilot, no Strata. |
| `src/extension/browser/inspect.ts` | The internal, narrowly scoped page scripts: the bounded inspection walker, the live-viewport measurement and the element resolver with hit-testing. No unrestricted evaluation surface exists. |
| `src/extension/browser/adapter.ts` | Provider-independent adapter: discovery, identity, capability probing, CDP and LM-tool capture. |
| `src/extension/browser/exposure.ts` | The model-facing information exposure policy: the hidden implementation-detail keys, the compact payload reducers and the reusable redaction guard applied at the tool boundary. |
| `src/extension/browser/tool.ts` | The public `browser` hierarchical tool on the existing registry. |
| `src/extension/browser/host-vscode.ts` | The only module importing `vscode`; builds `NativeBrowserHost` by feature detection. |
| `src/extension/tools/workspace.ts` | `ToolResultImage` and `ToolResult.images`; the `browser` tool extra on `workspaceTools`. |
| `src/extension/tools/loop.ts` | Image-bearing tool results delivered as image parts beside the result. |
| `src/extension/chat/index.ts` | Capability-probed construction of the browser tool per window; approval wiring. |
| `package.json` | `"enabledApiProposals": ["browser"]` on the shipped manifest, plus the machine-scoped `moriarty.browser.coordinateScaleFactor` setting (default `0`, automatic; positive values are conventional display scaling in image pixels per CSS pixel). |
| `src/test/standalone/native-browser.standalone.ts` | 58 adapter/tool tests against a fake host, including the conventional display-scaling coverage, the input, viewport, coordinate-conversion, delivered-image and stale-refusal coverage, the Stage 3 geometry-fallback, inspection, element-reference, console and exposure coverage, and the serialized model-facing exposure-policy coverage. |
| `src/test/fixtures/native-browser-input-page.html` | The harmless local page a runtime verification loads: buttons, a text field, a hover target, scrollable content and a drag target. |
| `src/test/standalone/tool-image-results.standalone.ts` | 4 tool-loop image-delivery tests. |
| `scripts/native-browser-probe/` | The bounded runtime probe extension (Stage 1). |

---

## 1. Stage 1 — runtime capability verification

### Prepared, not executed here

`scripts/native-browser-probe/` is a scratch extension that probes both host surfaces against
a harmless local page, writes JSON to `PROBE_OUT`, and quits the editor. It is installed into a
disposable `--extensions-dir` and `--user-data-dir`; it never touches the user's profile, and it
does not bypass any consent mechanism.

An isolated launch against the installed VSCodium (`/usr/bin/codium`, scratch profile under
`/tmp`) was attempted. **The probe did not complete**: a fresh `--user-data-dir` profile stops at
the first-run/welcome state and the extension host never activated, so no results JSON was
produced. The launched instance was terminated and its scratch directories removed; no user
profile, setting or editor binary was modified.

### What is statically proven (from the installed bundles, feasibility report §1)

- Both installed distributions contain the native integrated browser and the `browser` proposal gate.
- `enabledApiProposals: ["browser"]` is a **runtime** gate ("proposed API is not enabled"), not an
  activation failure: an extension shipping that proposal activates normally on a host that does
  not know it, and simply sees no `window.browserTabs`. This is why the shipped Moriarty manifest
  can carry the proposal safely.
- `vscode.lm.tools` exposes `list_browser_pages`, `open_browser_page`, `screenshot_page`;
  `workbench.browser.enableChatTools` defaults to true in both builds; no Copilot dependency.

### Confirmed launch requirement (live VSCodium observation)

The proposed `browser` API is **not** active for an ordinarily installed Moriarty VSIX on
VSCodium: it requires the launch flag `codium --enable-proposed-api rjmacarthy.twinny`
(or `code --enable-proposed-api rjmacarthy.twinny` on Microsoft VS Code). With that flag, live verification confirmed `browser.list()`, `browser.man()` and `browser.query()` work, and a manually opened LCARS dashboard tab was discovered as `bt-1`. An earlier run recorded `Page.captureScreenshot` answering -32601 Method not found — but that observation was made with page-level verbs sent to the **root/browser-level session** the proposed API hands out (`BrowserTab.startCDPSession()` is a multiplexed stream, not a page session), so it is not evidence the host lacks capture support. The adapter performs the attach handshake (`Target.attachToBrowserTarget` → `Target.getTargets` → `Target.attachToTarget` with `flatten: true`, mirroring the thimo reference implementation) and routes `Page.reload` and `Page.captureScreenshot` on the attached page session.
**Superseded by later live testing:** on the corrected page-session routing, VSCodium answered both `Page.reload` and `Page.captureScreenshot`, screenshot bytes reached the configured vision model as an image part, and refresh followed by capture worked. The -32601 observation was root-session misrouting, exactly as this document concluded. No editor binary, shared setting or consent mechanism was modified; `--enable-proposed-api` is a per-launch argument the maintainer supplies.

### Remaining Stage 1 items for the maintainer (bounded, maintainer-authorized)

1. Run the probe in an editor whose profile is already initialized, or interact with the first-run
   wizard once, to obtain close semantics and LM-tool consent behaviour; `Page.reload` and
   `Page.captureScreenshot` byte evidence has since been obtained by live testing.
   The remaining runtime item is interaction on a real page: the input, viewport and coordinate
   mapping capabilities in §8 are protocol-verified in simulation and not yet runtime-verified.
2. Confirm the same against Microsoft VS Code as the secondary target.
3. Confirm the shipped Moriarty VSIX activates with the proposal present on VSCodium.

Runtime capability has been confirmed by live testing for tab discovery, refresh and screenshot
capture with multimodal delivery. No capability is claimed as runtime-proven beyond that; the adapter
degrades cleanly when a surface is absent, so an unproven surface costs an operation, not a failure.

---

## 2. Stage 2 — the native browser adapter

### Identity rules

- Every tab receives a **Moriarty-issued id** (`bt-1`, `bt-2`, …) the first time the adapter sees
  it, bound to the native `BrowserTab` handle. The id survives navigation and refresh; only
  `onDidCloseBrowserTab`, or a handle no longer listed by the window, invalidates it.
- Tabs the user opened **before** any Moriarty operation are registered first, because every
  operation syncs the window's tab list before issuing an id. An opened tab can therefore never
  take a user tab's id, and `browser.open` refuses a handle that is already registered rather
  than treating an existing tab as the one it opened.
- LM-tool page ids are **corroborating metadata only**. They are parsed from host listing lines
  (`Page ID: <uuid> (url)`), never correlated to a handle by URL alone, and a screenshot whose page
  id cannot be established unambiguously is refused with the candidate count rather than guessed.

### Capability discovery and degradation

Capabilities are **re-probed on every read** (`BrowserCapabilities` is a getter): `proposedApi`, the
three LM tool ids, and the per-operation `canList/canOpen/canRefresh/canScreenshot/canClose`. This is
deliberate: the native browser LM tools register lazily when the workbench browser tool set
activates, which can happen after the adapter is constructed, so a probe frozen at construction can
miss `screenshot_page` and strand the LM screenshot fallback. `canRefresh` is true only when a CDP
session exists on a handle — the `workbench.action.browser.reload` command exists but its argument
contract is unverified, so it is not counted as a proven capability and is not used. A host exposing
nothing yields clean `CAPABILITY_UNAVAILABLE` refusals, and the tool is not offered at all
(`hostHasBrowserCapability` gates registration in the chat host).

### Authorization boundary

`list` and `screenshot` are reads. `open`, `refresh` and `close` are mutations that require the
host's approval wiring (`options.approve`); without it they are refused with `APPROVAL_REQUIRED`,
never run. The adapter operates the user's own authenticated session in place: no credentials,
cookies or tokens are extracted, duplicated or managed, and there is no external browser server,
MCP bridge or automation dependency.

### Hierarchical tool compliance

`browser` is one namespace on the existing `moriartyHierarchy` registry — not five flat tools and
not a parallel dispatch mechanism. Methods: `list`, `open`, `refresh`, `screenshot`, `close`, plus
the discovery methods `query`, `grep`, `man`. Calls are parsed with `parseChain` and dispatched with
`invokeChain`, so chained invocations (`browser.list().man()`) work without a new mechanism. Each
operation returns a registered result envelope (`resultType` + `result`), and every contract
(`browser_tabs`, `browser_tab`, `browser_refresh`, `browser_image`, `browser_close`,
`hierarchical_discovery`, `hierarchical_manual`) is registered with `registerResult`. The
screenshot envelope carries the capture's SHA-256 `contentHash` and byte length as evidence
metadata beside the observation identity the loop records.

---

## 3. Stage 3 — multimodal tool results (a reusable capability, not a browser workaround)

`ToolResult.images?: ToolResultImage[]` is a general capability on the result contract: any tool may
carry image evidence, with a data URL, MIME type, raw byte length and description. The browser
adapter is its first producer.

Delivery in the tool loop (`deliverToolImages`):

- Images travel as `image_url` parts in a **user-role message beside the tool-result turn** — in
  native mode after the `tool` message, in text mode after the `<tool_result>` turn — using the
  existing image transport, with no second pipeline.
- The accompanying text note labels the image **"Tool-produced, not user-attached"** and names the
  producing tool and invocation (`shot (0.0)`), so tool-produced images are never misattributed to
  the user.
- **Image bytes never enter the textual context**: the result text carries metadata only, and the
  streamed answer is asserted to contain no base64.
- Bounded per result (`MAX_TOOL_IMAGES_PER_RESULT`); overflow is named in the note
  ("2 further image(s) not delivered") rather than sent. The adapter additionally refuses a capture
  above `maxImageBytes` (default 4 MiB) instead of shrinking it.
- **Vision-less hosts**: `deliverToolImages: false` keeps the image evidence but sends no image part,
  and the result text says the image was captured but not delivered. Acquisition and delivery are
  therefore distinguishable by construction.

### The existing MCP image-result limitation

MCP tool results currently reduce image parts to the placeholder `"[image]"`. This assignment does
not rewrite MCP. Because delivery now hangs off `ToolResult.images` rather than off the browser, a
future MCP change only needs to map an MCP image content part into `ToolResult.images`; the loop,
the bounds, the labelling and the provider transport are already in place and unchanged.

---

## 4. Stage 4 — background rendering (investigation only, nothing implemented)

Recorded in `docs/Moriarty_Native_Integrated_Browser_Background_Rendering.md`. The key distinction
is between an **inactive editor tab** (still laid out, usually captureable, possibly throttled) and
a **genuinely offscreen rendering surface** (`background: true`, possibly not attached to a visible
surface — unproven). Every deferred capability hangs off the adapter's existing per-tab
`startCDPSession()` hook: virtual viewport via `Emulation.setDeviceMetricsOverride`, device pixel
ratio and orientation, capture without revealing, and reliable 1920×1080 / 1080×1920 capture. The
initial adapter therefore does not block any of them: it holds handles, keeps handles out of the
visible-area assumption, and never focuses a tab by default (`preserveFocus: true`).

---

## 5. Stage 5 — verification

Bounded, repository-local harness runs on this working tree (no assertions weakened). These are the
Stage 1–3 baseline runs recorded when those stages landed; the current gates are §8.5 and §9.

| Run | Result | Exit code |
|---|---|---|
| `npm run test:sqlite -- --file=src/test/standalone/native-browser.standalone.ts` | 11 passing, 0 failing, 0 skipped | 0 |
| `npm run test:sqlite -- --file=src/test/standalone/tool-image-results.standalone.ts` | 4 passing, 0 failing, 0 skipped | 0 |
| `npm run test:sqlite` (full standalone suite, `TWINNY_TEST_WORKERS=4`) | 1719 passing, 0 failing, 9 skipped (1728 discovered) | 0 |

Defects found and fixed by reading the actual failure output rather than hypothesising:

1. **CDP method binding** — `session.onDidReceiveMessage` was detached from its object, so `this`
   was lost and every CDP operation threw. Bound to the session; refresh and screenshot now work.
2. **Native tab identity on open** — the window was not synced before issuing an id, so a manually
   opened tab was displaced and the opened tab took `bt-1`. Every operation now syncs first.
3. **Closed-tab reconciliation** — re-registering a handle resurrected a closed entry. Closed state
   is no longer overwritten by registration; a closed tab stays closed until the window lists it again.
4. **Fake-host fidelity** — the fake exposed a snapshot of `browserTabs` instead of a live getter,
   hiding tabs opened after construction. The fake now exposes a live getter, as the real host does;
   the ambiguous-correlation test therefore exercises the real refusal path.
5. **Test-fixture fidelity for the loop** — the loop streams each step summary ahead of the answer,
   so the fixture asserts the reply finishes with the model's answer and that no image byte reaches
   the streamed text (stronger than the original equality), and the text-mode fixture emits a call in
   the host's actual text-mode syntax instead of a native `toolCalls` chunk the text mode ignores.
 6. **Screenshot capture fallthrough** — the screenshot path previously threw a misleading
    "browser.refresh capture failed" error when the CDP verb failed; it now falls through to the
    native LM `screenshot_page` tool and the diagnostic names the operation correctly.
    `Page.reload` stays independent of the capture verb.
7. **Page-list URL parsing** — `parsePageList` captured the wrapping `)` from a paren-wrapped
   `Page ID: <uuid> (url)` listing line, so the parsed URL never matched the tab URL and the LM
   fallback found zero candidates. The URL extraction now stops at wrapping punctuation.
8. **Frozen capability / late LM tool registration** — the live VSCodium run refused
   `browser.screenshot` with "exposes no screenshot_page LM tool" even though the tool exists in
   the bundle. The adapter froze `capabilities` at construction and the host surface snapshotted
   `lm.tools`/`invokeTool` once, so a `screenshot_page` that registered after the adapter was built
   was never seen and the LM fallback stayed stranded. `capabilities` is now a getter re-probed on
   every read, and the host exposes `lmToolIds`, `invokeLmTool` and `browserTabs` as live getters.
   A regression test models the exact live case: tool absent at construction (clean refusal), then
   registered (LM fallback used).
 9. **Root-level CDP misrouting** — the adapter sent `Page.captureScreenshot`/`Page.reload`
    straight to the multiplexed stream `startCDPSession()` hands out, which is the browser/root
    session; page-scoped verbs there answer -32601 (the live observation). The adapter now
    establishes the page session by attach handshake (`Target.attachToBrowserTarget` →
    `Target.getTargets` → `Target.attachToTarget` with `flatten: true`) and routes `Page.*`
    on its flattened `sessionId`, with an implicit-routing fallback for auto-routing proxies
    and CDP error records surfaced instead of counted as success. The tests model the
    multiplexed protocol, including rejection of page commands sent to the root session.

Screenshot delivery through a **real multimodal provider request** is not demonstrated here: it
needs a configured vision model and a maintainer-authorized browser tab. The delivery path is proven
up to the request payload (image parts on the wire, labelled, bounded); the provider-side receipt
remains a Stage 5 item for the LCARS dashboard acceptance test.

---

## 6. Compatibility limitations and failure modes

- **No proposed API** (host without the proposal enabled): listing and opening fall back to the LM
  tools; refresh and close are unavailable (`canRefresh`/`canClose` false) and refuse cleanly.
- **No LM tools** (chat feature inactive): only the proposed API path works.
- **Ambiguous page identity**: refused with the candidate count; `pageId` may be passed explicitly.
- **Duplicate URLs**: two tabs with the same URL are distinct handles with distinct Moriarty ids;
  targeting is by handle, never by URL search.
- **Multiple editor windows**: the adapter is per window; ids are window-scoped and not portable.
- **Hidden or inactive tabs**: capture may return stale frames; this is a Stage 4 probe item.
- **CDP capture verb unavailable**: the screenshot falls through to the LM `screenshot_page` tool.
  Live testing on the corrected page-session routing answered the verb, so this fallthrough is now a
  degradation path rather than the observed one. If neither surface can serve the capture, the
  operation refuses with `CAPABILITY_UNAVAILABLE` naming the operation.
- **Capture above the byte bound**: refused, never silently shrunk.
- **Vision-less model**: captured, retained, explicitly not delivered.

---

## 7. Recommended implementation stages from here

1. Runtime-verify the §8 interaction capabilities against the fixture page in an editor launched with
   the proposal flag: click, type, scroll, drag, viewport emulation and the coordinate mapping.
2. Confirm the shipped VSIX activates on VSCodium with the proposal present.
3. Acceptance on a real authenticated tab: `browser.list()` → `browser.screenshot()` → a click derived
   from the reported coordinate mapping → verification of the resulting page state.
4. Only then evaluate Stage 4 background rendering, and a future MCP image mapping onto
   `ToolResult.images`.

---

## 8. Stage 2 interaction, viewport control and the coordinate contract

Implemented on the existing adapter, registry, CDP transport and image pipeline: no redesign, no
Playwright, Puppeteer, MCP, external browser instance, OS-level input injection or additional server.

### 8.1 Operations

One public tool identity, `browser`, on the existing `moriartyHierarchy` registry:

| Method | Purpose | CDP verbs | Authorization |
|---|---|---|---|
| `click` | Single, double or repeated clicks at CSS viewport coordinates | `Input.dispatchMouseEvent` (`mouseMoved`, `mousePressed`, `mouseReleased`) | mutation |
| `move` | Pointer movement and hover | `Input.dispatchMouseEvent` (`mouseMoved`) | mutation |
| `scroll` | Horizontal and vertical wheel scrolling | `Input.dispatchMouseEvent` (`mouseWheel`) | mutation |
| `drag` | Pointer drag between coordinates | `Input.dispatchMouseEvent` (press, interpolated moves, release) | mutation |
| `type` | Text entry into the focused element | `Input.insertText` | mutation |
| `key` | Individual keys and modifier combinations | `Input.dispatchKeyEvent` (`keyDown`/`rawKeyDown`, `keyUp`) | mutation |
| `viewport` | Query, configure and reset viewport emulation | `Page.getLayoutMetrics`, `Emulation.setDeviceMetricsOverride`, `Emulation.clearDeviceMetricsOverride`, `Emulation.getDeviceMetricsOverride` | query is a read; configure/reset are mutations |

Sequencing:

- **Click** — one `mouseMoved` to the target, then a press/release pair per click, each pair carrying
  its own `clickCount`, so the pair matching the requested count is what the page reads as a double
  click. The press is held by the operation until its release is dispatched.
- **Drag** — press at the start, bounded interpolated moves (default 5, bound 50), release at the
  endpoint. The press is held for the whole sequence.
- **Key** — `keyDown` then `keyUp`. A character-producing key is dispatched as `keyDown` carrying its
  text; a key that produces none is `rawKeyDown`. Held modifiers travel as the CDP modifier bitmask
  (Alt 1, Control 2, Meta 4, Shift 8) and suppress the character text, so a Ctrl combination is not
  typed; Shift uppercases it. The key is held until its key-up is dispatched.
- **Cleanup** — every input operation runs inside one page session whose `finally` releases whatever
  the operation still holds (mouse button, key) before the session closes. A cancellation or failure
  therefore cannot leave a button or modifier down on the page, and a cleanup failure never masks the
  error that caused it.
- **Scroll without coordinates** — the wheel is dispatched at the centre of the page's CSS layout
  viewport measured by `Page.getLayoutMetrics` at scroll time; the result reports `scrollPointSource`
  (`measured`, `caller`, `emulated`, `unresolved`) instead of assuming a point.

### 8.2 Coordinate contract

Screenshot pixels and CDP input coordinates are **not** the same space, and the adapter never treats
them as equal. `browser.screenshot` measures, on the same page session as the capture:

- `imageWidth`/`imageHeight` — the actual pixel dimensions, decoded from the captured bytes (PNG IHDR
  or the JPEG start-of-frame marker), not assumed from the request;
- `cssWidth`/`cssHeight` — the CSS viewport the page reported at capture;
- `deviceScaleFactor` — from `Emulation.getDeviceMetricsOverride`, or derived from the image-to-CSS ratio;
- `scrollX`/`scrollY` — the CSS visual viewport offsets at capture;
- `pixelsPerCssX`/`pixelsPerCssY` and `cssPerImageX`/`cssPerImageY` — the two conversions;
- `basis` — which surface produced each number; and `note` — what may not be assumed.

**The model performs no coordinate arithmetic.** The conversion is performed internally by Moriarty:
a screenshot pixel position is sent with `coordinateSpace: "image"` together with the capture's
`captureHash`, and the adapter resolves it to CSS viewport coordinates from the mapping of the
recorded capture. Omitting `coordinateSpace` means the coordinates are CSS viewport pixels, so every
call that predates this stage keeps exactly its meaning. Each input result reports both the supplied
and the resolved coordinates, the mapping source, and any staleness.

The image space is the image **the model was given**, not necessarily the captured PNG. The delivered
size is recorded per capture (`deliveredWidth`, `deliveredHeight`, `deliveredResize`) and may be stated
explicitly per call, so a delivery step that rescaled the image is accounted for rather than assumed
away. This host's multimodal delivery transmits the captured bytes unchanged, and that is reported as
such rather than presumed.

A capture whose host reported no metrics (the LM `screenshot_page` path) carries `basis: unmeasured`
and no ratios — nothing is invented, and an image-space call then uses the configured fallback ratio or
is refused with the reason.

### 8.3 Viewport control

- `Emulation.setDeviceMetricsOverride` applies to the identified tab's page session: the emulation is a
  property of that tab, independent of the visible editor's dimensions, and it moves, replaces or
  focuses no other tab. Landscape 1920×1080, portrait 1080×1920 and arbitrary validated dimensions are
  supported, with a configurable device scale factor.
- A dimension left out falls back to this adapter's recorded state for the tab and then to the host's
  live metrics, so one dimension can flip orientation.
- `reset` clears the override and returns the tab to the host-controlled viewport.
- This host opens and closes a CDP session per operation, so the recorded emulation is **re-applied**
  at the start of each later session and the operation reports `viewportReapplied`. Whether emulation
  survives a closed session is a host property; the query path reports what the host actually reports
  rather than what was applied.
- **Inactive and hidden tabs**: not claimed. No workbench modification forces offscreen rendering in
  this stage; see `docs/Moriarty_Native_Integrated_Browser_Background_Rendering.md`.

### 8.4 Bounds and failure reporting

- Argument validation precedes any session: a refused coordinate, button, modifier, key, dimension or
  text opens no CDP session and touches no tab.
- Bounds: click count ≤ 8, drag steps ≤ 50, viewport dimensions ≤ 10000, device scale factor ≤ 8,
  typed text ≤ 8192 characters (refused, never truncated), each CDP command bounded by the adapter's
  request timeout.
- A CDP error is surfaced as `CAPABILITY_UNAVAILABLE` naming the verb; an invalid argument is surfaced
  as `INVALID_ARGUMENT` naming the argument; a closed or unknown tab as `TAB_NOT_FOUND`. A host that
  rejects the `Input` domain fails the input operation and keeps refresh and capture working.

### 8.5 Verification

| Run | Result | Exit code |
|---|---|---|
| `npm run test:sqlite -- --file=src/test/standalone/native-browser.standalone.ts` | 46 passing, 0 failing, 0 skipped | 0 |

The fake host models the multiplexed protocol plus the page's observable input state (held button, key
down, received text, scroll offset), so sequencing and cleanup are asserted against state. Coverage:
exact tab and page-session routing, mouse press/release sequencing, single and double clicks, button and
modifier bitmasks, scrolling at the measured centre and at a supplied point, drag interpolation with
cleanup on a mid-sequence transport failure, text insertion and its bound, key sequencing with modifier
suppression, viewport configure/query/reset independence per tab, emulation re-application, screenshot
dimensions and coordinate conversion, unmeasured LM geometry, invalid arguments, closed tabs,
authorization enforcement, unsupported `Input` verbs, and preservation of the existing operations.

`src/test/fixtures/native-browser-input-page.html` is the harmless local page for a runtime run: buttons,
a double-click target, a text field, a hover target, scrollable content and a drag target, logging every
event it receives, with no network access. The tests above are **simulated protocol tests**; they do not
establish that VSCodium renders and reacts to those events. Live equipment controls are never exercised.

**Stopped for maintainer acceptance before merging.**

---

## 9. Coordinate correction (implemented)

Built on the existing adapter, registry, CDP transport and image pipeline. No redesign, no Playwright,
Puppeteer, MCP, external browser instance, OS-level input injection or additional server.

### 9.1 The configured fallback scaling factor

- `moriarty.browser.coordinateScaleFactor` is declared in the shipped manifest: numeric, `"scope":
  "machine"`, default `0` (automatic), `minimum: 0`.
- `0` means automatic: coordinates come only from measured mappings, and no fallback is invented.
- A positive value uses **conventional display-scaling semantics**: it is image pixels per CSS pixel,
  so `1` is 100%, `1.25` is 125%, `1.8` is 180% and `2` is 200%. Moriarty **divides** image
  coordinates by it to obtain CSS viewport coordinates.
- The reciprocal multiplier Moriarty applies internally is an implementation detail: it is reported as
  `coordinates.scale`, while `coordinates.scaleFactor` reports the conventional factor and
  `coordinates.configuredScaleFactor` reports the configured value verbatim when the setting supplied
  the mapping. The setting's meaning is never the reciprocal.
- The chat host passes a resolver that reads the setting **per input call**, so a settings change takes
  effect without rebuilding the window's adapter.
- A non-finite, negative or absurd value (above 100) is refused with its exact reason rather than applied.

### 9.2 Conversion is internal, with a reported source

Preference order, reported every time in `coordinates.source`:

1. `measured_capture` — the measured pixel-to-CSS mapping of this tab's newest recorded capture;
2. `configured_fallback` — `moriarty.browser.coordinateScaleFactor`, used only when no measurement exists;
3. refusal — a call with neither is refused naming what to do, never clicking an assumed position.

Measured wins over configured even when both are available, and the note says which supplied it.
A measured mapping is computed against the **delivered** image dimensions, so `coordinates.imageWidth`
reports the image space the model actually saw rather than the captured PNG.

### 9.3 Stale geometry detection

Two checks, one bounded `Page.getLayoutMetrics` command and only when a capture exists to compare with:

- **Capture identity**: a cited `captureHash` that is not the tab's newest capture is named as stale,
  and the mapping used is identified by its own hash.
- **Viewport change**: the live CSS viewport differing from the CSS viewport the capture measured (a
  re-applied emulation, a resized surface, a navigation) is reported as stale geometry.

Staleness is reported, not silently absorbed: the operation still resolves coordinates from the newest
mapping, and `staleNote` says what became stale so a re-capture is the documented recovery.

### 9.4 Observation association

`captureObservations` associates a capture content hash with the observation UUID recorded for it, so a
coordinate-based input can cite the screenshot it derived its coordinate from. The result reports
`observationMatch` as `matched`, `mismatch` or `unverified` — an association the host wiring does not
supply is said to be unverified rather than inferred. The host-side wiring of recorded observation UUIDs
onto capture hashes is the remaining step; the adapter mechanism and the reporting are in place.

### 9.5 What results carry

- `coordinates` on every coordinate-bearing input: `space`, `supplied`, `css`, `source`, `scale`, the
  image-space dimensions, `captureHash`, `observationId`, `observationMatch`, `stale`, `staleNote` and
  `note`.
- A drag reports both endpoints: `coordinates` for the end point plus `dragStart` and
  `dragStartCoordinates`, and the interpolation runs in CSS space between the resolved endpoints.
- The screenshot result carries `coordinates` (measured mapping), `imageSpace` (the delivered image
  dimensions and their basis), `captureHash` and `howToTarget`, which tells the model to send image
  pixels and let Moriarty convert.

### 9.6 Manuals

`browser.man()` and every input method's manual state that the conversion is internal and that the model
performs no arithmetic; the parameter vocabulary carries the same constraint on `x`, `y`, the drag
endpoints and `coordinateSpace`. Redundant coordinate arithmetic is therefore not asked of the model.

### 9.7 Live evidence

Live VSCodium testing (maintainer-run, not automated here): the calibration page reported DPR 1.80; all
four CSS pointer-movement tests produced exact coordinates with zero offset; ARM → EXECUTE completed
through browser clicks and screenshot inspection alone. The underlying CDP input transport is therefore
demonstrated on real application interaction and was not redesigned.

---

## 10. Native browser calibration (roadmap — designed, NOT implemented)

Calibration is on the implementation roadmap as a **discoverable hierarchical browser method**, not exclusively a UI feature.

**Authoritative plan:** `docs/Moriarty_Native_Browser_Calibration_Implementation_Plan.md` (design and staged implementation plan). Nothing in it has been implemented; the section below is the roadmap summary and constraint set.

### 10.1 Method contract (planned)

- `browser.calibrate({tabId})` — diagnostic only; measures targeting accuracy and needs no approval.
- `browser.calibrate({tabId, apply:true})` — promotes a **validated** mapping to that tab; a mutation, so it goes through the approval wiring.
- `browser.calibrate({tabId, inspect:true})` — reads the stored mapping, its geometry signature and validity.
- `browser.calibrate({tabId, reset:true})` — drops that tab's calibration mapping.

Registered additively on the existing `moriartyHierarchy` namespace with a `browser_calibration` result contract, so `query`, `grep` and `man` discovery works on it. The model can invoke it itself when it recognises inaccurate visual targeting, unavailable coordinate measurements or inconsistent interaction results.

### 10.2 What is measured, and how

Three accuracy classes, measured separately and never conflated:

1. **CDP input accuracy** — dispatched CSS coordinate versus what the page's telemetry observed. Deterministic; a residual here is a transport problem, not a mapping problem.
2. **Screenshot-to-CSS transformation accuracy** — delivered image pixels versus CSS viewport, per axis with positional offsets. Deterministic; this is what calibration corrects.
3. **Model visual targeting accuracy** — whether the coordinate the model chose from the image lands on the intended visual target. Scored deterministically by hit test; the model only supplies candidates.

Measurement prefers determinism over model arithmetic. Scaling is measured and validated **independently per axis**, including offsets, and anisotropy is reported rather than averaged into one number.

### 10.3 Isolated tab and mandatory context isolation

Calibration runs in a tab Moriarty opened for itself: it never navigates, clicks or displaces a user-owned tab, and preserves authentication and tab identity.

**Context isolation is a mandatory architectural requirement, enforced as an explicit execution boundary — not an instruction asking the model to forget.** The parent operation is suspended at the tool boundary; calibration runs as a detached execution unit with its own operation identity and its own minimal inference sub-context. Calibration screenshots, intermediate tool calls, speculative reasoning, failed targeting attempts and obsolete coordinate transformations must not enter the parent conversation, parent summaries, compaction, operational-state reconstruction or automatic retrieval. Bounds apply to inference requests, duration and retries; recursive calibration is refused; cancellation and failure must not corrupt the parent operation or replace the last validated mapping; and the parent resumes without invalidating its provider context cache.

The authoritative coordinate transformation stays in the browser subsystem, never in conversational memory. Only a compact structured result returns to the parent.

### 10.4 Settings, evidence and invalidation

- Calibration **never writes** `moriarty.browser.coordinateScaleFactor`. It may only propose the measured factor, stated in the same conventional display-scaling semantics as the setting itself (image pixels per CSS pixel, where `1` is 100% and `2` is 200%), for the maintainer to choose.
- Calibration evidence is retained separately in the existing evidence system with its own operation and observation identities.
- A mapping is invalidated when viewport, zoom, DPR, emulation or image-delivery geometry changes, and revalidated by a bounded re-run. A failed revalidation never replaces the last validated mapping.

### 10.5 The future UI control

The planned UI control must invoke this same implementation — the same handler, result contract and evidence recording — and introduces no separate calibration subsystem. It is documented, not implemented.

Boundaries unchanged from Stage 2: no workbench modification, no forced offscreen rendering, no OS-level input injection, no external server, no live equipment controls in automated tests, and simulated protocol tests are never presented as VSCodium runtime verification.

---

## 11. Model-facing information exposure (implemented)

Live testing established that screenshot acquisition, mouse input and configured coordinate
conversion work, including with the tab hidden, another application focused and VSCodium minimized.
The problem was not capability: exposing coordinate conversion details during ordinary operations
caused unnecessary reasoning, speculative calculations and potential context contamination.

The stated objective is explicit: **not to conceal browser failures**, but to stop a *successful*
operation from continuously teaching the model implementation details it has no reason to consider.
The verified CDP transport and the coordinate conversion implementation were preserved unchanged.

### 11.1 What an ordinary operation now reports

`src/extension/browser/exposure.ts` holds the policy. A successful input reports `tabId`, `mode`,
the dispatched event names in order, and the effect (button, click count, modifiers, delta,
characters, key). A capture reports its content hash, byte length, MIME type, mode, tab and URL,
plus one sentence on how to target the image. Dropped from every ordinary payload: scaling factors,
reciprocal multipliers, device pixel ratio, conversion formulas, resolved CSS coordinates, mapping
provenance, the measured geometry, delivered-image detail, and the repetitive conversion prose.

`howToTarget` is deliberately **not** hidden — it is the concise targeting instruction the manuals
must carry, and it says what to send, never how it is converted. `captureHash` stays as well, because
citing the capture is what keeps a coordinate associated with the image it came from, and existing
callers that pass it keep working unchanged.

### 11.2 What is retained, and where

Nothing is discarded. The adapter keeps the complete resolution per conversion in a bounded
newest-last record set (`MAX_RETAINED_COORDINATES` = 20) and emits it as `toolcalls` diagnostic
telemetry. The single route to it is the new read-only method `browser.diagnostics({tabId})`, which
returns every retained mapping with its factor, multiplier, source, supplied coordinates, resolved
CSS coordinates, staleness and notes. It needs no approval wiring, so a model can measure targeting
accuracy without a permission prompt.

### 11.3 Where the policy is enforced

`ToolResult.output` is the payload the loop serialises (`toolResultMessage` in text mode, the native
tool-message content in native mode), so the tool boundary is the single point where browser metadata
becomes model-facing text. Both the direct-operation path and the chained-invocation path are reduced
identically. A reusable `redactImplementationDetails` guard strips hidden keys at any depth from any
model-facing rendering, so retained evidence, automatic retrieval, compaction references and
operational-state reconstruction cannot reintroduce a detail the boundary withheld.

**Honest limit:** `project()` in `context/projector.ts` is explicitly pure and writes nothing, so
redaction was not applied inside it; the guard is applied before serialisation, which is why the four
sinks receive reduced payloads by construction. Whether every retained-evidence rendering path is
reached was not confirmed for all of them.

### 11.4 Investigation: screenshot-relative targeting as the default

Making image-relative targeting the default would **silently reinterpret existing calls** — a call
that omits `coordinateSpace` today means CSS viewport pixels, and reinterpreting it would move the
pointer to a different position. That is forbidden here, so the default is unchanged at the wire level.

What changed is the interface's presentation: the namespace manual, the parameter vocabulary, the
tool description and guidance all lead with "send the pixel position you see in the screenshot", so
image-relative targeting is the natural convention a model encounters first, while `coordinateSpace`
`css` remains available explicitly. A true default flip needs an explicit opt-in setting rather than
a silent semantic change; that is recorded as a candidate, not implemented.

### 11.5 Failure reporting

A coordinate mapping that cannot be resolved is refused with a concise, actionable diagnostic: take a
fresh `browser.screenshot()`, and consult `browser.man()` for the calibration route. It never offers
the arithmetic that would replace the conversion. An unmeasured capture states `unmeasured` with a
re-capture route. Stale geometry surfaces as `geometryStale` plus that same recovery, while the
explanation of *what* went stale stays in the retained record.

### 11.6 Calibration interaction

Calibration (§10) remains designed and not implemented. Two constraints are recorded against it now:
it must return only a compact structured result to the parent operation under the same exposure policy,
and its intermediate content must not reintroduce conversion detail into the parent's context.
It therefore shares this policy rather than bypassing it.

### 11.7 Verification

| Run | Result | Exit code |
|---|---|---|
| `npm run test:sqlite -- --file=src/test/standalone/native-browser.standalone.ts` | 52 passing, 0 failing, 0 skipped | 0 |

Coverage asserts on the **serialized model-facing payload**, not on internal tool-result objects:
every hidden key is absent at every depth for input, screenshot, chained and stale payloads;
conversion prose and the step summary teach nothing; the dispatched CDP coordinate is still the
resolved CSS value; retention behind the boundary still carries the complete metadata;
`browser.diagnostics()` reports the factor, multiplier and notes; the guard strips detail from an
arbitrary retained payload while leaving non-detail fields intact, returns non-JSON text unchanged
and cannot inflate past its bound; and the manuals carry no conversion mathematics.

Three pre-existing tests asserted the payload policy this stage reverses (the screenshot carrying the
mapping, the tool reporting both spaces, and the old refusal wording). They were rewritten to assert
the new policy with the substantive coverage retained at the adapter level — no assertion was weakened.

Six real defects were found from the actual harness output and fixed rather than papered over:
the guard listing `howToTarget` while also requiring it; `captureHash` dropped from the reducer;
`diagnosticEvent` given a `tabId` context field that `DiagnosticContext` does not have; edits that
lost trailing terminators and displaced a closing `})`, producing `TS1005`/`TS1128` compile failures;
and a duplicated property. **A zero-test compile failure is a failure, not a pass**, and it was fixed
before any pass was claimed.


**Stopped for maintainer acceptance before merging.**
## 12. Custom element interaction investigation and the test bench

Live use reported that the Home Assistant sidebar hamburger responds reliably to browser clicks while
LCARS custom controls (TEST LIGHT, POWER ON, POWER OFF, selectors) repeatedly did not, even though
manual operator interaction worked, live entity-state repainting worked, and an earlier browser-driven
ARM interaction through a development console that also used Shadow DOM succeeded.

### 12.1 What static analysis of the dispatch path establishes

The click sequence in the adapter is `Input.dispatchMouseEvent` `mouseMoved` → `mousePressed` →
`mouseReleased`, with the press/release pair carrying the resolved CSS coordinate, `buttons` from the
button bit table, its own `clickCount`, and the modifier bitmask. Coordinates are dispatched **unrounded**
(`coordinate()` validates finiteness and returns the value unchanged), and `pointerType` is left to
Chromium's default of `mouse`. So the transport reproduces an ordinary user's mouse interaction;
nothing in the sequencing distinguishes a custom element from a plain button.

**No browser-subsystem defect was established by this investigation, and none was invented.** Shadow DOM
was not treated as the cause. The hypothesis that fits all reported evidence is *model visual targeting*:
the hamburger is a large, tolerant target, while closely packed LCARS controls give a small estimation
error no room to land. That is a targeting and screenshot-geometry question, not an event-delivery one —
and the bench below is what separates the two.

### 12.2 The bench fixture (`assets/moriarty-browser-test.html`)

The operator-authored fixture is included deliberately and extended, preserving every pre-existing
identifier, element and behaviour (telemetry outputs, the A–E calibration arena, toggle/counter/reset,
pointer and click markers, the event log). Added control variants, each with the **same toggle and
counter behaviour** and the same geometry, differing only in DOM construction:

| Variant | Construction |
|---|---|
| `plain-button` | ordinary `<button>` |
| `css-div` | CSS-styled `div` with a click listener |
| `css-span` | CSS-styled `span` with a click listener |
| `custom-no-shadow` | custom element, no shadow root at all |
| `custom-open-shadow` | custom element with an open shadow root |
| `custom-nested-shadow` | nested custom elements across two shadow boundaries |
| `custom-closed-shadow` | custom element with a closed shadow root |
| `nested-scroll` | control inside nested scrolling containers |
| `transformed-round-clipped` | CSS transform, rounded geometry, overflow clipping |

The page exposes `window.__bench` with `targets()` reporting each variant's **live CSS viewport centre**
at two decimal places with its width, height and whether it lies in the viewport — deterministic
coordinates independent of any model visual estimation — plus `report()`, `reset()` and `scrollTo()`.
Every variant records pointerdown, pointerup and click with coordinate, event target, composed path,
`isTrusted` and actual handler invocation counts.

Nothing on the page calls a DOM handler directly: every state change comes from a real dispatched
event, so a passing run is genuine interaction rather than a simulated success.

### 12.3 What was actually verified, and how

The fixture was executed in a real DOM (jsdom, a declared devDependency — no new dependency added):
both script blocks parse, the bench reports all nine variants, a real dispatched click toggles **all
nine** and increments their invocation counts, the trace carries two-decimal coordinates, targets,
composed paths and `isTrusted`, the nested variant genuinely has two shadow boundaries, the no-shadow
variant creates no root at all, reset clears state and the trace, and the nested scroll container moves
by the requested amount. **Zero page script errors**, exit 0.

`src/test/standalone/browser-bench.standalone.ts` carries this as regression coverage: 9 tests,
asserting script parsing, preservation of every pre-existing identifier, uniqueness, no network calls,
variant presence, toggling, event recording, shadow-boundary structure, reset and scrolling.

**These are fixture-level DOM verification, not browser runtime verification.** Nothing here exercises a
live browser, a live VSCodium runtime, CDP hit-testing, or any application state outside the page.
Foreground and background operation, CDP hit-testing of each variant, composed-path retargeting across
real boundaries, nested scroll offsets under dispatched wheel events, and transformed geometry against
screenshot pixels all **remain to be verified against a live browser** using the bench's reported
coordinates. That verification is not claimed here.

### 12.4 Exposure policy preserved

No diagnostic measurement or event trace enters ordinary model-facing browser payloads. The bench's
measurement surface is a page-side API used by tests and by an operator, not a public `browser` method;
no unrestricted JavaScript execution was introduced as a browser method. The reduction boundary in
`src/extension/browser/exposure.ts` is unchanged, so retained evidence, automatic retrieval,
compaction and operational-state reconstruction still cannot reintroduce conversion detail.

### 12.5 Real defects found and fixed during this work

Found from actual output rather than hypothesised, and fixed:

- `TRACE` was declared `const` but reassigned in `record()`, throwing on **every** recorded event.
- A `replace_text` used a whole-line replacement against a substring match, duplicating the
  `record(...)` prefix and producing `SyntaxError: Unexpected token '{'`.
- An original css-span continuation line survived a range replacement, leaving an orphan duplicate.
- `centerOf(probe)` referenced a variable removed by the same edit, throwing `ReferenceError`.
- Output element ids derived from the kind name did not match the markup's ids.
- `querySelector` cannot cross a shadow boundary, so shadow-root controls were unreachable.
- **The `custom-no-shadow` variant silently had an open root**: `createElement` upgrades a defined
  custom element immediately, so `dataset.shadow` assigned afterwards was invisible to the
  constructor. The variant now parses markup so the constructor sees its mode — found by a failing
  assertion, not by inspection.

A zero-test compile failure (`Cannot find name 'Script'`, from an import inserted inside the block
comment) is a failure, not a pass, and was fixed before any pass was claimed.

### 12.6 Remaining limits

- Root cause of the LCARS failures is **not established**. The bench is the instrument that separates
  coordinate targeting from event delivery; the live run using it has not been performed here.
- jsdom does not implement `shadowRoot === null` for closed roots, so closure is asserted from the
  requested mode rather than from the DOM's reported property.
- Geometry measurements are zero under jsdom, so coordinate values are verified for **format** only;
  real coordinates require a live browser.
- `--enable-proposed-api rjmacarthy.twinny` remains required at launch.

---

## 13. Stage 3 — geometry acquisition, structural inspection, element references and console observation

Implemented on the existing adapter, registry, CDP transport, hierarchical tool and exposure policy.
No redesign, no Playwright/Puppeteer/MCP, no external browser instance, no unrestricted JavaScript
evaluation surface, no application-handler invocation, no backend service calls.

### 13.1 Automatic geometry acquisition (implemented)

- `captureGeometry` validates every `Page.getLayoutMetrics` measurement as a finite positive number;
  a successful protocol response is never assumed to carry usable geometry.
- When the metrics surface reports no usable viewport, the same page session answers a narrowly scoped
  internal `Runtime.evaluate` measurement of the live viewport (innerWidth/innerHeight, device pixel
  ratio, scroll offsets, visual viewport). Measurement is the primary mapping mechanism; the configured
  `coordinateScaleFactor` stays only a fallback.
- The measured image-to-CSS ratio is validated against the reported device pixel ratio; a disagreement
  is reported with the measured ratio authoritative, so zoom and emulation effects are accounted by
  measurement rather than assumed away.
- The LM screenshot fallthrough measures geometry over the tab's own CDP page session when the handle
  offers one, so an LM capture is measured rather than reported unmeasured — this corrects the live
  "unmeasured: true" defect. A handle without a session stays honestly unmeasured.
- Stale geometry now refuses: image-space coordinates tied to an older capture or an older viewport are
  never resolved against a newer mapping; the refusal names a fresh `browser.screenshot()` as the
  recovery. The configured fallback, the delivered-image accounting and the observation association are
  unchanged.

### 13.2 Structural inspection — `browser.inspect` (implemented)

- One bounded `Runtime.evaluate` walker over light DOM, custom elements, recursively nested open
  Shadow DOM, slotted content (slot `assignedNodes`, duplicates suppressed) and same-origin frames;
  cross-origin frames are skipped, closed Shadow DOM is reported unreachable (host capability limit).
- Filters: text substring, CSS selector, interactive, visible. Bounds: limit (default 150, max 500),
  depth (default 10, max 24), element text bounded to 160 characters.
- Explicit `geometry` option: bounding rectangles, content/scroll dimensions, padding, margins, font
  size and weight, overflow and clipping. Explicit `styles` option: a bounded subset of computed styles.
  Neither is part of an ordinary inspection; the complete DOM and all computed styles are never returned.
- Every inspected element receives an opaque `el-N` reference scoped to the tab and document lifecycle:
  a structural path (child/shadow/slot/frame steps) plus a fingerprint of tag, id and text. Resolution
  replays the path and compares the fingerprint; navigation, replacement or a foreign tab refuses with
  an actionable stale-reference result. Retention is bounded (400 references, oldest released first).

### 13.3 Element-relative interaction (implemented)

- `browser.click` and `browser.move` accept `elementId` instead of coordinates. The resolver recomputes
  current geometry, validates availability, visibility and enabled state, scrolls into view explicitly
  only when needed (only containers holding the element move; no navigation, no unrelated container, no
  operating-system focus), selects a valid exposed point with real hit-testing (`elementFromPoint` plus
  `composedPath` across shadow boundaries), and dispatches through the existing native
  `Input.dispatchMouseEvent` sequence. The geometric centre is not assumed clickable.
- Obscured, clipped, disabled, invisible and offscreen targets refuse with their exact reason;
  `elementId` together with `x`/`y` is refused. Coordinate-based operations keep their existing meaning
  exactly; both routes use the same dispatcher.

### 13.4 Console observation — `browser.console` (implemented)

- A lazily started per-tab collector session enables the Runtime and Log domains and keeps listening:
  `Log.entryAdded` (console messages and browser-reported errors) and `Runtime.exceptionThrown`
  (JavaScript exceptions) are captured into a bounded buffer (500 entries, oldest dropped).
- The result states when collection began and never claims messages emitted before it. Levels
  (error/warning/info/all) and a bounded limit filter the answer; kinds distinguish exception, console
  and browser_error. The collector session is released when the tab closes or the adapter is disposed.
- Console information never enters ordinary operation results; it is retrieved explicitly.

### 13.5 Exposure policy extended (implemented)

- Inspect payloads: references, tag, text, role, accessible name, interactive/disabled/visible state and
  viewport intersection; geometry/styles only when explicitly requested. The viewport's pixel ratio and
  traversal notes never cross. Console payloads carry `origin` instead of any hidden key and the honest
  collection window. Both the direct and the chained invocation paths are reduced identically.
- `inspect` and `console` are reads; element-targeted clicks remain mutations behind approval.

### 13.6 Test bench extension (implemented)

- `assets/moriarty-browser-test.html` gains `disabled-control` and `obscured-control` variants with the
  same construction discipline: every pre-existing identifier and behaviour is preserved. The bench
  regression suite covers eleven kinds; the disabled variant is asserted disabled and never toggled, and
  contributes no event record honestly.

### 13.7 Verification status

- **Implemented:** everything above — compile-clean, covered by the focused standalone suite.
- **Simulated-protocol verified:** the fake CDP host models the multiplexed protocol, the geometry
  fallback, inspection filtering and bounds, reference staleness and tab scoping, hit-test refusals,
  console collection and lifecycle, and the serialized exposure policy of the new contracts.
- **Not runtime-verified here:** the new contracts against the installed native browser. The packaged
  VSIX carries them; runtime verification on the bench (ordinary buttons, CSS controls, custom and
  nested/closed Shadow DOM, transformed and clipped elements, nested scrolling, obscured and disabled
  controls, stale references, navigation/reload invalidation, screenshot-relative targeting, viewport
  resizing, background operation) requires the operator's install/reload of the packaged build. Nothing
  is claimed as runtime-proven beyond the Stage 2 evidence recorded above.

### 13.8 Runtime verification on the installed build (observed)

- After the operator installed the packaged VSIX and reloaded, the live LCARS development tab was operated
  through the installed native browser. Both selector arrows were pressed through the existing genuine
  `Input.dispatchMouseEvent` sequence: the right arrow changed the mode INTENSIVE → QUICK and the left arrow
  changed QUICK → INTENSIVE. Each transition was confirmed by a subsequent CDP capture whose content hash
  changed — genuine handler invocation and resulting state change, not simulation.
- `browser.inspect` reached the `lcars-selector` host on the installed build: an opaque reference, visible,
  in-viewport, with its exact CSS rect (x 718.15, y 958.23, 500×60) returned through the explicitly requested
  geometry option. The arrows and mode display themselves sit inside the host's **closed** Shadow root and
  are honestly unreachable from the Runtime.evaluate walker and the CDP DOM surface — a host capability
  limitation, never faked. Traversal needed depth 24; the default depth 10 does not reach panel content
  in deeply nested application DOM.
- Coordinate targeting used CSS-space points taken from the inspected element rect and succeeded on both
  arrows. An earlier image-space click at an estimated pixel was dispatched but produced no state change;
  image-space targeting on this surface remains calibration work rather than demonstrated reliability.
- Element-reference targeting against closed-shadow children is not runtime-exercisable on this surface;
  structural targeting therefore remains simulated-protocol verified until the bench is exercised live.

---

## 14. Final implementation and acceptance closeout

### 14.1 The Shadow DOM contradiction, resolved by runtime evidence

The earlier claim that the LCARS selector's arrows sit in a **closed** Shadow root and the claim that
DevTools reached and instrumented them are both true on different surfaces, and the inspection failures
were partly conflation defects, not shadow limitations:

- A full depth-24 text search for the mode-display text matched nothing anywhere in the reachable DOM,
  while an interactive search **truncated at its returned limit and stopped the traversal** before the
  panel. Depth, the work budget and the returned limit were entangled: the limit ended the walk.
- The content is therefore unreachable from page-script traversal at any depth tried — consistent with a
  closed root — while DevTools' flattened-tree surface reaches it. Both statements stand on their surface.

Implemented separation of the three bounds: traversal depth (targeted searches default 24, max 48), the
work budget (nodes visited; targeted searches 16000, max 50000) and the returned limit (max 500). A
targeted search now reaches deeply nested controls without flooding the inference context, and
`budgetExhausted` and `visited` are reported instead of absorbed.

A secondary inspection surface was added: the CDP DOM pierce route (`DOM.getDocument` with `pierce: true`,
`DOM.describeNode`, `DOM.getBoxModel`) tried when the page-script walker matches nothing. Whether this
host's DOM agent exposes closed-root children is measured by what the surface answers, never assumed.

### 14.2 Element identity, and a live defect found and fixed

Every inspected element is stamped with its issued `data-moriarty-ref` attribute; resolution checks the
stamp first, then replays the path and compares the fingerprint, so a replacement node carrying the same
tag and fingerprint is refused instead of silently authorized. Pierce-surfaced references carry a CDP
backend node id verified by `DOM.describeNode` at the point of use.

**Live defect found from runtime evidence and fixed:** the structural-path replay started at `document`
while the walker records `documentElement` with an empty path — every step was off by one and every
reference below the document root refused with "the structural path no longer resolves at step 0".
Observed on the installed build when first exercising element-relative clicks. The replay now starts at
`documentElement`, and a jsdom regression test resolves an element at depth, which fails against the
pre-fix replay. This is why structural targeting remains simulated-verified until the rebuild is loaded.

### 14.3 Calibration (implemented per the calibration plan)

`browser.calibrate` is registered additively on the existing namespace with the `browser_calibration`
contract:

- diagnostic (read): measures class A (dispatch fidelity, from the bench's own pointer telemetry) and
  class B (the image-to-CSS transformation, per axis, cross-checked against the page's reported
  geometry); class C (model visual targeting) runs only on an isolated inference surface and only when
  requested — the surface receives only the target description, its image and the question, attempts are
  bounded by the adapter, and intermediates never enter the parent conversation.
- `inspect` (read) reports the stored mapping with its geometry signature, validity and confidence.
- `reset` (read) drops the tab's mapping.
- `apply` (mutation, behind approval) promotes a **validated** mapping only; an unvalidated mapping is
  never applied; the last validated mapping is never replaced by a failed run.

Validation gates: class-A residual within tolerance, sample minimum, axis agreement (anisotropy reported,
never averaged) and a stable geometry signature. Confidence is derived, not asserted. Calibration never
writes `moriarty.browser.coordinateScaleFactor`; it proposes the measured factor in conventional
display-scaling semantics. An applied mapping is preferred for image-space targeting while its
geometry signature matches the live viewport, and falls back to the measured capture mapping when it
does not.

### 14.4 Console observation: runtime-verified exception, host limitation for messages

On the installed build, a deliberately thrown fixture exception was captured with kind `exception`,
level `error` and its source location — collection begins when the collector starts and earlier messages
are honestly unclaimed. However, emitted `console.log`/`warn`/`error` messages were **not** captured:
on this host's multiplexed stream `Runtime.exceptionThrown` is delivered to the collector while
`Log.entryAdded` is not. Recorded as a host capability limitation, not papered over: console-message
capture remains simulation-verified, exception capture is runtime-verified.

### 14.5 Runtime acceptance on the installed build (observed)

Verified through genuine native input dispatch on `bt-2` (the bundled bench fixture), with the page
reporting `Document focus NO` throughout — background operation:

- screenshot: measured geometry on a `file://` CDP capture (the unmeasured defect corrected).
- inspect: text/selector/interactive/visible filters, explicit geometry option, opaque references.
- CSS clicks at freshly measured centres: COUNTER incremented, plain-button handler invoked (ON, hits=1).
- image-space click with the capture hash: landed on target A (Target hits: 1) through the measured mapping.
- hover and drag: pointer reported the dispatched position exactly; drag endpoint exact; press counts 6/6 → 7/7.
- text entry (`Input.insertText`) and keyboard (`Input.dispatchKeyEvent`): the field echoed both.
- viewport configure and reset: the page's reported dimensions changed under emulation and returned.
- console: exception captured (see 14.4).

Defects and limits found by this exercise, recorded rather than absorbed:

- the structural-path replay defect (14.2) — fixed in source, runtime re-verification pending the rebuild.
- `Log.entryAdded` undelivered on this host's stream (14.4) — host limitation.
- **post-emulation coordinate divergence:** after configure+reset, dispatched CSS coordinates were
  observed by the page at exactly ×1.2 on both axes (dispatch 300,300 observed 360,360; diagnostics show
  the adapter dispatched CSS as supplied — the divergence is between the dispatched space and the page's
  observed space). Before emulation every dispatch matched exactly. Recorded as outstanding calibration
  work: the mapping must be re-measured after emulation changes; the calibration method measures exactly
  this class-A residual.
- the bench's own pointer/click marker overlays intercept hits at the last pointer position — a fixture
  characteristic, documented so a miss is attributable.

### 14.6 Evidence and exposure reconciliation

Coordinate and calibration diagnostics stay retained where they already are: the adapter's bounded
in-memory record set (served only by `browser.diagnostics()`) and the existing persistent diagnostic
trace (`diagnosticEvent` "toolcalls" records, rotated JSONL, mode 0600, redacted per category). No
independent persistent browser database was created. The exposure policy holds through serialized
model-facing payloads: the calibration payload carries measurement classes, validation, confidence, the
proposal and guidance — never raw scale numbers — asserted on the serialized output in the suite.

### 14.7 Capability classification

| Capability | Classification |
|---|---|
| Screenshot geometry acquisition, coordinate conversion, CSS/image/hover/drag/text/keyboard/viewport operation, inspect filters and geometry, console exceptions | Implemented and runtime-verified |
| CDP DOM pierce, stamped element identity, separated traversal bounds, calibration, console messages | Implemented and simulation-verified only (runtime pending the packaged build's install/reload) |
| Closed-root children unreachable from page-script traversal; `Log.entryAdded` undelivered on this stream | Unsupported by the current host, with evidence |
| Post-emulation coordinate divergence; image-space calibration on divergent surfaces; operator reload for the new contracts | Outstanding |

### 14.8 Gates

- `npx tsc -p . --noEmit` — exit 0.
- `npx eslint src --quiet` — exit 0.
- `npm run test:sqlite -- --file=src/test/standalone/native-browser.standalone.ts` — 68 passing, 0 failing, 0 skipped, exit 0.
- `npm run test:sqlite -- --file=src/test/standalone/browser-bench.standalone.ts` — 11 passing, 0 failing, 0 skipped, exit 0.
- `TWINNY_TEST_WORKERS=4 npm run test:sqlite` (full standalone suite) — 1787 passing, 0 failing, 9 skipped, exit 0.
- Version numbers unchanged.
### 15. Post-install runtime verification on the packaged build

The operator installed `~/source/moriarty-browser.vsix` and reloaded the window. This session exercised the new contracts against the installed native browser on the bundled bench fixture, in a freshly opened tab (`bt-3`), through genuine native input dispatch throughout, with the window reporting `visibility: hidden` (background operation).

#### 15.1 The coordinate divergence is stale host surface state, not a code defect

The ×1.2 dispatch divergence of 14.5 persists on the older tabs (`bt-1`, `bt-2`) across an extension reload and an explicit `Emulation.clearDeviceMetricsOverride` reset. A freshly opened tab dispatches CSS coordinates exactly — dispatch (300,300) observed (300.00, 300.00) — and diagnostics confirm the adapter dispatched CSS as supplied on both. The divergence is stale host-surface state on specific tabs, not a defect in the adapter or the mapping. Element-reference targeting works on a clean surface.

#### 15.2 Element-reference targeting (runtime-verified)

- click by reference: the toggle went OFF → ON (class `on`), handler invoked through the native mouseMoved/mousePressed/mouseReleased sequence — the structural-path replay fix of 14.2, now runtime-verified.
- move/hover by reference: the pointer landed exactly at the target's measured centre.
- a transformed, rounded, clipped control inside an open shadow root: clicked by reference, scrolled into view, handler invoked (ON, hits=1) — transform-aware geometry and open-shadow reachability.

#### 15.3 Refusals (runtime-verified)

- disabled element: refused ("reports a disabled state"), executed:false.
- obscured element: refused ("no point of the element is exposed to hit-testing; something overlaps or clips it"), executed:false — no click-through of an overlay.
- stale reference after reload: refused ("no longer carries the inspected reference stamp ... it is unmarked"), executed:false — the stamped-identity guarantee of §A holds; a replacement node is not authorized by path+fingerprint alone.
- foreign-tab reference: refused ("belongs to tab bt-3, not bt-2 ... never resolve across tabs").
- stale capture: citing an older capture hash when a newer capture exists refused ("coordinates derived from an older capture are not resolved against a newer mapping"), executed:false — §2's guarantee.

#### 15.4 Input operations (runtime-verified)

- text entry (`Input.insertText`): the field echoed VALUE: MOR.
- keyboard (`Input.dispatchKeyEvent`): the key appended (VALUE: MORa).
- drag: press at start, interpolated moves, release at end; the pointer ended exactly at the endpoint.
- wheel scroll: scrolled to the top; a top element re-entered the viewport.
- screenshot-relative targeting: an image-space click with the capture hash landed on the console-log button and its handler fired through the measured mapping.

#### 15.5 Calibration (runtime-verified measurement; gating safe)

On the clean tab, class A (dispatch fidelity) measured a sub-pixel residual (0.5px x, 0.67px y, rms 0.79px) and class B (image-to-CSS transformation) measured residual 0 with proposed factor 1.5003. Validation correctly refused mappings — fewer-than-minimum samples, and class-A residual beyond tolerance when out-of-viewport targets were sampled. The factor is proposed; `moriarty.browser.coordinateScaleFactor` is never written.

#### 15.6 Console (runtime-verified exception; message limitation unchanged)

The deliberate fixture exception was captured (kind exception, level error, source location). Emitted console messages remain uncaptured — `Log.entryAdded` undelivered on this host's stream (14.4).

#### 15.7 Host capability observations recorded

- viewport emulation is applied but clamped to the host surface (requested 1000×700, page reported 800×561); reset returns the tab to the host-controlled viewport.
- `Page.getLayoutMetrics` under a device-metrics override does not report the emulated size the way `innerWidth` does, so the staleness geometry-change trigger does not catch emulation-induced changes; the capture-hash trigger covers the principal risk.
- no navigation operation exists on the current tool surface, so URL-change invalidation is not exercisable; reload invalidation is verified and references are URL-bound.
- calibration class A samples out-of-viewport targets whose dispatches yield garbage residuals; validation rejects them, so behaviour is safe. Recorded as an outstanding measurement refinement (sample only in-viewport targets, or scroll each into view).

#### 15.8 Classification update

| Capability | Classification |
|---|---|
| Element-reference click/move, stamped identity, stale/foreign/disabled/obscured refusal, screenshot-relative targeting, text/keyboard/drag/scroll, transformed+open-shadow targeting, calibration measurement, console exception | Implemented and runtime-verified |
| Console messages (`Log.entryAdded`) | Unsupported by the current host, with evidence |
| Emulation-induced geometry staleness via `getLayoutMetrics`; navigation invalidation (no navigate operation) | Outstanding |
| Calibration out-of-viewport sampling exclusion; persistent coordinate divergence invalidation | Implemented and simulation-verified (runtime verification pending rebuild) |

## 16. Pre-merge calibration fixes (implemented, simulation-verified)

Two maintainer-requested fixes, both in `browser.calibrate`, resolved before merging.

### 16.1 Out-of-viewport targets excluded from sampling

Calibration sampling now filters the bench's deterministic `inViewport` geometry before collecting class-A (and class-C) samples, so a below-the-fold centre never contributes a garbage residual to dispatch fidelity. The measured class-A residual is now the true transport residual, not contaminated by out-of-viewport targets. Regression test: `calibrate samples only in-viewport targets; out-of-viewport centres are excluded`.

### 16.2 Persistent coordinate divergence invalidates the mapping

When class-A samples show a persistent, systematic coordinate divergence — a stable scaling factor or near-constant offset across every sample, detected deterministically from the residual-to-dispatched-coordinate relationship — the tab's stored calibration mapping is invalidated and the result reports `reopenRequired: true` with guidance to reopen the tab (`browser.close()` then `browser.open()`). The divergence is never compensated for silently, and nothing is applied on a diverged surface. This addresses the x1.2 stale host-surface state observed at runtime: calibration refuses an unstable host input surface and asks for a fresh tab rather than working around it. Regression test: `persistent coordinate divergence invalidates the mapping and reports the tab needs reopening` (simulates the x1.2 host state via the fake host's coordinate scaling).

Both fixes pass the focused browser suite (70 passing) and the bench suite (11 passing); TypeScript and lint are clean. Runtime verification against the installed build is outstanding until the candidate is rebuilt and reinstalled.

**Stopped for maintainer acceptance before merging.**
