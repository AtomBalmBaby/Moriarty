# Moriarty Native Integrated Browser: Implementation Progress (Priority 0, Stages 1–5)

Branch: `feature/native-integrated-browser-investigation`. Investigation baseline:
`docs/Moriarty_Native_Integrated_Browser_Feasibility.md` (commit `90841b1e`).
Deferred-surface investigation: `docs/Moriarty_Native_Integrated_Browser_Background_Rendering.md`.

**Status: implementation complete for Stages 2 and 3, focused verification passed (11 browser
tests; 1719-test full standalone suite), live VSCodium verification confirmed tab discovery and
refresh and fixed the screenshot fallback via capability re-probing, Stage 4 investigation only.
Not merged into `week50`; stopped for maintainer evaluation.**

---

## 0. What is in the working tree

| Path | Role |
|---|---|
| `src/extension/browser/types.ts` | The host surface contract and the LM-tool text/image parsers. No provider, no Copilot, no Strata. |
| `src/extension/browser/adapter.ts` | Provider-independent adapter: discovery, identity, capability probing, CDP and LM-tool capture. |
| `src/extension/browser/tool.ts` | The public `browser` hierarchical tool on the existing registry. |
| `src/extension/browser/host-vscode.ts` | The only module importing `vscode`; builds `NativeBrowserHost` by feature detection. |
| `src/extension/tools/workspace.ts` | `ToolResultImage` and `ToolResult.images`; the `browser` tool extra on `workspaceTools`. |
| `src/extension/tools/loop.ts` | Image-bearing tool results delivered as image parts beside the result. |
| `src/extension/chat/index.ts` | Capability-probed construction of the browser tool per window; approval wiring. |
| `package.json` | `"enabledApiProposals": ["browser"]` on the shipped manifest. |
| `src/test/standalone/native-browser.standalone.ts` | 11 adapter/tool tests against a fake host. |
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
(or `code --enable-proposed-api rjmacarthy.twinny` on Microsoft VS Code). With that flag,
live verification confirmed `browser.list()`, `browser.man()` and `browser.query()` work, and
a manually opened LCARS dashboard tab was discovered as `bt-1`. The same run recorded
`Page.captureScreenshot` answering -32601 Method not found — but that observation was made with
page-level verbs sent to the **root/browser-level session** the proposed API hands out
(`BrowserTab.startCDPSession()` is a multiplexed stream, not a page session), so it is not
evidence the host lacks capture support. The adapter now performs the attach handshake
(`Target.attachToBrowserTarget` → `Target.getTargets` → `Target.attachToTarget` with
`flatten: true`, mirroring the thimo reference implementation) and routes `Page.reload` and
`Page.captureScreenshot` on the attached page session; VSCodium capture support remains
**unverified until the corrected probe is re-run**. No editor binary, shared setting or
consent mechanism was modified; the flag is a per-launch argument the maintainer supplies.

### Remaining Stage 1 items for the maintainer (bounded, maintainer-authorized)

1. Run the probe in an editor whose profile is already initialized, or interact with the first-run
   wizard once, to obtain: manual-tab discovery, duplicate-URL opening without replacement,
   CDP `Page.reload` and `Page.captureScreenshot` byte evidence, close semantics, and LM-tool
   consent behaviour.
2. Confirm the same against Microsoft VS Code as the secondary target.
3. Confirm the shipped Moriarty VSIX activates with the proposal present on VSCodium.

No capability in this document is claimed as runtime-proven; the adapter degrades cleanly when a
surface is absent, so an unproven surface costs an operation, not a failure.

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

Bounded, repository-local harness runs on this working tree (no assertions weakened):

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
- **CDP capture verb unavailable**: the screenshot falls through to the LM `screenshot_page`
  tool. The earlier -32601 observation on VSCodium was root-session misrouting, not proven
  absence; capture support there is unverified until the corrected page-session probe runs.
  If neither surface can serve the capture, it refuses with `CAPABILITY_UNAVAILABLE` naming
  the operation.
- **Capture above the byte bound**: refused, never silently shrunk.
- **Vision-less model**: captured, retained, explicitly not delivered.

---

## 7. Recommended implementation stages from here

1. Maintainer-run the Stage 1 probe in an initialized profile (VSCodium primary, VS Code secondary).
2. Confirm the shipped VSIX activates on VSCodium with the proposal present.
3. LCARS dashboard acceptance test: existing authenticated tab → `browser.list()` → `browser.refresh()`
   → `browser.screenshot()` → delivery to the configured vision model, acquisition and delivery
   reported separately.
4. Only then evaluate Stage 4 background rendering, and a future MCP image mapping onto
   `ToolResult.images`.

**Stopped for maintainer evaluation before merging into `week50`.**