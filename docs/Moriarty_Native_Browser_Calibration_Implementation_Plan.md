# Moriarty Native Browser Calibration — Design and Implementation Plan

**Authority:** Browser calibration implementation plan. Public hierarchy, parameter
vocabulary, discovery and response conventions are governed by
[Moriarty Hierarchical Design](Moriarty_Hierarchical_Design.md), revision 3.3.

**Audience:** any coding agent (Moriarty or a successor model) working in fresh conversations, one stage at a time.
**Working-tree rule:** establish the current repository root and branch before every stage; run all development, Git, build and test operations in that working tree. Do not assume a checkout path or branch from this plan.
**Repository:** the current working tree · **Branch at planning time:** `feature/native-integrated-browser-investigation` · **HEAD at planning time:** `22ac57b4`.
**Status of this document:** design **and** implementation plan. **Nothing in this document has been implemented.** Every capability it describes is future work, and every statement about existing behaviour below was measured on this tree at planning time.

**Prerequisite status (measured, this tree):**

| Stage | State | Evidence |
|---|---|---|
| Stage 2 — interaction and viewport control | implemented, committed, pushed | commit `a0d22246`; `npm run test:sqlite -- --file=src/test/standalone/native-browser.standalone.ts` 32 passing / 0 failing, exit 0 |
| Stage 3 — coordinate correction | implemented, committed, pushed | commit `22ac57b4`; focused browser suite 45 passing / 0 failing, exit 0; full `TWINNY_TEST_WORKERS=4 npm run test:sqlite` 1753 passing / 0 failing / 9 skipped, exit 0 |
| Live calibration / LCARS run | maintainer-run, not automated here | DPR 1.80 reported; four CSS pointer movements exact with zero offset; ARM → EXECUTE completed by clicks and screenshot inspection alone |

So the CDP input transport and the internal coordinate conversion are demonstrated and **must not be redesigned**. Calibration builds on them.

**Authoritative references**

| Document / file | Role |
|---|---|
| `docs/Moriarty_Native_Integrated_Browser_Implementation_Progress.md` | The browser implementation record. §9 is the coordinate correction that is implemented; §10 is the planned calibration control, now superseded by this document. |
| `docs/Moriarty_Native_Integrated_Browser_Feasibility.md` | Identity rules (§4) and the hierarchical contract (§8) that `browser.calibrate()` inherits. |
| `docs/Moriarty_Hierarchical_Design.md` | Namespace, method, parameter-vocabulary and result-contract conventions. |
| `src/extension/browser/adapter.ts` | The authoritative coordinate transformation and capture records. Calibration extends it; it does not replace it. |
| `src/extension/browser/tool.ts` | The single public `browser` identity and its approval wiring. |
| `src/extension/chat/operation-lifecycle.ts` | The operation model that the calibration isolation boundary must respect. |
| `src/extension/tools/loop.ts` | The tool boundary, observation recording and projection hooks. |
| `docs/Moriarty_Context_Management_and_Evidence_Reuse_Design.md` | The context/compaction/retrieval rules calibration must not violate. |

---

## Progress Log (the only cross-conversation memory; update at the end of every stage)

Status values: `todo` · `in-progress` · `done` · `blocked`. A stage is `done` only when every acceptance criterion in its section is met **and** its verification numbers are recorded here with actual exit codes and pass/fail/skip counts.

| Stage | Title | Status | Date | Verification (command → actual counts) | Notes / deviations |
|---|---|---|---|---|---|
| 0 | Tree audit: confirm every symbol this plan cites, and locate the four context sinks | todo | — | — | Not started. |
| 1 | Calibration page fixture and deterministic target model | todo | — | — | Not started. |
| 2 | Measurement classes A (CDP input) and B (screenshot→CSS), per-axis | todo | — | — | Not started. |
| 3 | Class C (model visual targeting) behind the isolation boundary | todo | — | — | Not started. |
| 4 | Result contract, apply/inspect/reset, invalidation | todo | — | — | Not started. |
| 5 | Evidence integration and hierarchical manuals | todo | — | — | Not started. |
| 6 | UI control invoking the same implementation | todo | — | — | Not started. |

**Hard rules for every stage**

1. **No version numbers change.** `package.json` `version` stays as it is; a stage must not touch it.
2. **Do not redesign** the CDP transport, the hierarchical registry, the image-evidence pipeline or the coordinate conversion. Extend them.
3. **No Playwright, Puppeteer, MCP, external browser instance, OS-level input injection or additional server.**
4. **Never navigate, interact with or displace a user-owned tab.** Calibration targets a tab it identified itself.
5. **Never silently write `moriarty.browser.coordinateScaleFactor`.** The setting is machine-scoped and user-owned; calibration may only propose it.
6. **No workbench modification to force offscreen rendering.** Inactive-tab rendering stays unclaimed without evidence.
7. **Do not exercise live equipment controls** in automated tests.
8. **Report actual exit codes and counts.** Timeouts, interrupted runs and zero-test runs are not passes. Never weaken an assertion to obtain a pass.
9. **Stop for maintainer acceptance before merging.**
10. **Locate code by symbol name, not by the line numbers in this document.**

---

## 1. Requirements, and where each is satisfied

The maintainer's requirement set, mapped to the section that answers it. This mapping is the acceptance basis for the whole document.

| # | Requirement | Answered by |
|---|---|---|
| 1 | Calibration is a discoverable hierarchical browser method, not exclusively a UI feature | §3 |
| 2 | The model can invoke `browser.calibrate()` itself on inaccurate targeting, unavailable measurements or inconsistent interaction | §3.2, §12 |
| 3 | Self-contained Moriarty-owned calibration page with deterministic targets, pointer telemetry, persistent click feedback | §4 |
| 4 | Deterministic measurement and calculation preferred over model arithmetic | §5, §6 |
| 5 | Distinguish CDP input accuracy, screenshot→CSS transformation accuracy and model visual targeting accuracy | §5 |
| 6 | Measure and validate scaling independently per axis, including positional offsets | §6.2 |
| 7 | Calibrate in an isolated tab; never interact with or navigate away from the user's application | §7.1 |
| 8 | Structured results, measured error, provenance and confidence in the resulting mapping | §9 |
| 9 | Diagnostic-only, apply validated results, inspect and reset | §3.3 |
| 10 | Invalidate/revalidate on viewport, zoom, DPR, emulation or image-delivery geometry change | §10 |
| 11 | Never silently overwrite the user's configured fallback scaling factor | §11 |
| 12 | Integrate with the existing evidence system and hierarchical discovery manuals | §8, §13 |
| 13 | Actionable guidance when mapping is unavailable or suspected invalid | §12 |
| 14 | The future UI control invokes this same implementation, no second subsystem | §14 |
| 15 | **Context isolation is a mandatory architectural requirement**, an explicit execution boundary — not an instruction to forget | §15 (mandatory) |
| 16 | No recursive calibration; cancellation and failure must not corrupt the parent or replace the last validated mapping; resume without invalidating the provider context cache | §15.6–§15.10 |

---

## 2. Current architecture, as measured on this tree

Nothing here is assumed; each line names a symbol that exists now.

**Browser subsystem** — `src/extension/browser/`:

- `NativeBrowserAdapter` holds `registry: Map<string, RegisteredTab>`, `handles`, `viewports: Map<string, BrowserViewportState>` and `captures: Map<string, BrowserCaptureRecord>` with a monotonic `captureSequence`. `latestCapture(tabId)` exposes the newest capture; `recordCapture(tabId, bytes, mimeType, geometry)` records one.
- `withPageSession(operation, tabId, work)` opens the page-scoped CDP session (attach handshake, `flatten: true`) and releases held input in its `finally`.
- `resolveSupplied(context, operation, space, supplied, identity)` performs the internal image→CSS conversion. Preference order, measured: `measured_capture` → `configured_fallback` → `BrowserArgumentError`. A drag resolves both endpoints and interpolates in CSS space.
- `configuredScaleFactor()` reads `moriarty.browser.coordinateScaleFactor` per call in conventional display-scaling semantics — image pixels per CSS pixel, where `1` is 100%, `1.25` is 125%, `1.8` is 180% and `2` is 200% — refusing non-finite, negative or above-`MAX_COORDINATE_SCALE_FACTOR` (100) values. `0` means automatic. Moriarty divides image coordinates by the configured factor, and the reciprocal multiplier it applies internally is reported separately as `coordinates.scale`.
- `staleGeometry(context, record, identity)` runs one bounded `Page.getLayoutMetrics` and reports capture-identity mismatch and CSS-viewport change as `staleNote`.
- `observationMatchOf(record, identity)` reports `matched` / `mismatch` / `unverified`; `captureObservations` maps a capture `contentHash` to an observation UUID. **The host-side wiring of that map is not in place yet** — the mechanism reports `unverified` honestly.
- `viewportCentre(context)` measures the layout-viewport centre; `emulated` state falls back to the recorded emulation.
- `coordinateIdentity(args, operation)` and `coordinateSpaceOf(value, operation)` validate identity and space at the boundary; accepted space aliases are `css`/`viewport`/`page` and `image`/`pixels`/`screenshot`.
- Bounds measured: `MAX_CLICK_COUNT` 8, `MAX_DRAG_STEPS` 50 (`DEFAULT_DRAG_STEPS` 5), `MAX_VIEWPORT_DIMENSION` 10000, `MAX_DEVICE_SCALE_FACTOR` 8, `DEFAULT_MAX_TYPE_CHARS` 8192, `DEFAULT_CDP_TIMEOUT_MS` 15000, `DEFAULT_LM_TIMEOUT_MS` 15000, `DEFAULT_MAX_IMAGE_BYTES` 4 MiB.
- `BrowserCoordinateMappingSource = "css" | "measured_point" | "measured_capture" | "configured_fallback"`; `BrowserCoordinateResolution` carries `supplied`, `css`, `source`, `scale` (the internal CSS-pixels-per-image-pixel multiplier), `scaleFactor` (the conventional image-pixels-per-CSS-pixel factor that produced it), `configuredScaleFactor` (the configured value verbatim when the setting supplied the mapping), image dimensions, `captureHash`, `observationId`, `observationMatch`, `stale`, `staleNote`, `note`.
- `imageSizeOf(bytes, mimeType)` decodes PNG (IHDR) and JPEG (SOF) dimensions from the bytes without decoding the image.
- Tool surface: `READ_METHODS` = `list, screenshot, query, grep, man, viewport`; `INPUT_METHODS` = `click, move, scroll, drag, type, key`. Mutations go through `options.approve`; without approval wiring a mutation is refused, never run.
- Registration is on the shared `moriartyHierarchy` registry (`registerNamespace`, `registerMethod`, `registerResult`, `registerParameter`), dispatched with `parseChain` / `invokeChain`. `registerMethod` refuses a duplicate method name, so a new method is additive and cannot silently replace one.

**There is no mapping store today.** The only per-tab coordinate authority is the newest capture record plus the configured setting. Calibration therefore introduces a new, bounded per-tab calibration store — additive, and it does not displace the capture records.

**Operation and context machinery** — measured:

- `src/extension/chat/operation-lifecycle.ts`: `OperationLifecycle.run(body)` nests runs into **one shared operation** (`depth`), tracked in an `AsyncLocalStorage` store; `cancel(reason)` aborts the controller and announces the terminal without waiting; `raceAbort` rejects as soon as the signal aborts even if the work never settles; `contextCancelled` / `contextOperationId` read the store. `operation-lifecycle.standalone.ts` exists (15 cases recorded in the context-management plan's log).
- `src/extension/tools/loop.ts`: `ToolLoopOptions.onToolResult(call, result)` resolves to the observation id the host recorded; `ToolStep.observationId`; `pause(ms, signal)` rejects as cancelled when `signal` aborts; `project(segments, settings, context)` is the Stage-8 projector hook; `projectionFacts(observationIds)` reads boundary facts; `contextDiagnostics` records counts and durations only and never carries prompt content.
- `src/extension/context/projector.ts`: `SegmentDecision = "kept" | "reference" | "compact_reference" | "removed"`; `project` is pure and writes nothing.
- `src/extension/context/strategies.ts` and `src/extension/context/diagnostics.ts`: compaction decisions recorded, rendering gated; `/compact` handled in `src/extension/chat/index.ts`.
- `src/extension/inference/context-window.ts`: `serverProbeOf(provider)` caches the server capacity probe per provider key for `KEEP_CONFIRMED_MS` (confirmed) / `KEEP_UNCONFIRMED_MS` (unconfirmed). **This is the provider context cache a resumed parent must not invalidate.**
- `src/extension/todos/evidence.ts`: `compactToolEvidence`, `compactEvidenceText`, `observationArguments`, `MAX_EVIDENCE_TEXT` 1000, `redactEvidence`.
- `src/extension/todos/evidence-context.ts`: `renderRecentObservations(projection)` feeds recent observations into context; `unresolvedFailures`.
- `src/extension/tools/evidence.ts`: `storedResultAnswerer(access)` answers a read-only repeat from stored bytes. `QUERY_EVIDENCE_TOOL_NAME = "query_evidence"` is the single retrieval identity.
- `TodoToolObservationInput` carries `itemId`, `toolName`, `arguments`, `output`, `evidenceOutput`, `failed`, `requestId`, `executionId`, `executed`, `startedAt`, `finishedAt`. `RetainedObservationEvidence` carries `observationId`, `observedAt`, `listRevision`, `retained`, `complete`.

**Not yet located, Stage 0 must confirm** (do not treat these as facts): the exact place `src/extension/chat/index.ts` assembles the parent conversation message list; the exact "operational-state reconstruction" path; whether any existing segment carries a scope class that calibration could reuse. Stage 0 names them before Stage 3 begins.

---

## 3. Design: `browser.calibrate()` as a hierarchical method

### 3.1 Method contract

One new method on the existing `browser` namespace, registered additively with `moriartyHierarchy.registerMethod`. No new tool identity, no new dispatch mechanism.

```
browser.calibrate({tabId:"bt-1"})                            # diagnostic only, no state change
browser.calibrate({tabId:"bt-1", apply:true})                 # apply a validated mapping to the tab
browser.calibrate({tabId:"bt-1", inspect:true})               # read the current mapping and its validity
browser.calibrate({tabId:"bt-1", reset:true})                 # drop this tab's calibration mapping
browser.calibrate({tabId:"bt-1", targets:6})                  # bounded target count (default 6, bound 12)
```

Registered result type: `browser_calibration`, with its own `registerResult` manual and `operations: ["query","grep","man"]` so the existing discovery methods work on it.

Parameter vocabulary is additive: `apply`, `inspect`, `reset`, `targets` are new concepts; `tabId` is reused. No existing concept changes type or description, because `registerParameter` refuses a conflict.

### 3.2 Authorization class

`calibrate()` in **diagnostic, inspect and reset** form is a **read** of Moriarty's own measurement state on an isolated tab: it dispatches input only to the calibration tab it owns. `calibrate()` with `apply:true` is a **mutation** of the tab's coordinate authority and therefore goes through `options.approve` like every other input operation.

This distinction is real, not cosmetic: a diagnostic call must not require approval, so a model can measure accuracy when targeting is suspected bad, without a permission prompt. An apply call changes what subsequent clicks resolve to, so it is approved.

### 3.3 Modes and their exact effects

| Mode | Effect | Writes anything |
|---|---|---|
| diagnostic (default) | measure classes A and B, report error and confidence | calibration record + evidence only |
| `apply:true` | promote the validated mapping to this tab's authoritative coordinate source, replacing nothing else | calibration store entry for this tab |
| `inspect:true` | report the stored mapping, its geometry signature, validity and age | nothing |
| `reset:true` | drop this tab's calibration mapping; subsequent image-space input falls back to measurement or the configured setting, and refuses if neither exists | calibration store only |

`apply` **never** writes `moriarty.browser.coordinateScaleFactor`. See §11.

---

## 4. The calibration page (self-contained, Moriarty-owned)

A new fixture in the existing fixture pattern (`src/test/fixtures/native-browser-input-page.html` is the measured precedent: marked regions, an event log, no network access). The calibration page must be **different** from that fixture, because it measures rather than merely reacts:

- **Deterministic targets:** a bounded grid of marked rectangles at known CSS coordinates, each with a stable id, a known CSS rect, and a distinct colour/pattern so an image can be checked against it.
- **Pointer telemetry:** the page records every `mousedown`, `mouseup`, `mousemove`, `wheel` event with its own `clientX/clientY`, `button`, `buttons`, `modifiers`, and which element received it. Telemetry is read back over the tab's CDP session — this is the deterministic measurement channel, and it needs no model.
- **Persistent click feedback:** results survive navigation and re-reads, so a click's effect can be inspected after the fact and after a capture.
- **Geometry disclosure:** the page reports its own `devicePixelRatio`, viewport size and scroll offsets from inside the document, so the host's numbers can be cross-checked against the page's.
- **No network access, no external resources, nothing it connects to.**

The page is opened through the existing `open()` path, which is measured to refuse a handle already registered and to preserve focus. Calibration therefore opens a **new tab it owns**, never a user tab.

---

## 5. The three accuracy classes (distinct by design)

Conflating these is the failure mode this design exists to prevent. Each is measured separately and reported separately.

**Class A — CDP input accuracy (dispatch fidelity).** Does a dispatched `Input.dispatchMouseEvent` at CSS (x, y) produce input the page observes at that same CSS position? Measured **entirely deterministically**: dispatch at a known CSS point, read the page's telemetry, compute `observed − dispatched` per axis. No image, no model. A nonzero residual here is a transport problem, **not** a coordinate-mapping problem, and must be reported as such.

**Class B — screenshot→CSS transformation accuracy.** Does the ratio and offset between delivered image pixels and the CSS viewport reproduce the page's own geometry? Measured **deterministically**: decode delivered image dimensions (`imageSizeOf`), read `Page.getLayoutMetrics`, read `Emulation.getDeviceMetricsOverride`, read the page's own reported DPR/viewport. Cross-check per axis. A nonzero residual here is a mapping problem, and it is what calibration must correct.

**Class C — model visual targeting accuracy.** Given the image the model was actually given, does the coordinate the model chose land on the intended visual target? The **scoring** is deterministic — target rects in CSS map to image-space rects by the class-B mapping, and a hit test decides whether a candidate coordinate falls inside the intended target. The **only** model involvement is producing candidate coordinates. Class C is the sole reason an isolated inference context is needed (§15), and it runs only when class B cannot be measured deterministically or the maintainer asks for a visual-targeting assessment.

Ordering rule: **A before B before C.** If class A fails, classes B and C are reported as not measurable rather than being attributed to the mapping.

---

## 6. Measurement, per-axis calculation and validation

### 6.1 What is measured

Per tab, per calibration run, bounded to at most `targets` samples (default 6, bound 12) and a bounded click sequence:

- delivered image dimensions (decoded from the bytes actually delivered),
- captured image dimensions,
- CSS layout and visual viewport (`layoutMetricsOf`),
- device metrics override (`Emulation.getDeviceMetricsOverride`),
- the page's own reported DPR and viewport,
- per-sample dispatched CSS coordinate and observed CSS coordinate,
- per-sample intended target and whether the dispatched point landed in it.

### 6.2 Per-axis scale and offset

The mapping is affine and **per axis**, never isotropic:

```
cssX = imageX * scaleX + offsetX
cssY = imageY * scaleY + offsetY
```

- `scaleX = cssWidth / deliveredWidth`, `scaleY = cssHeight / deliveredHeight` from measurement.
- `offsetX`, `offsetY` from the visual-viewport offset and any measured residual; they are **zero when measured zero, never assumed zero.** The live run at DPR 1.80 measured zero offset on four CSS movements — that is evidence for zero, not a default.
- Both axes are validated **independently**. If `|scaleX − scaleY|` exceeds tolerance, the result reports anisotropy and names both values; it does not average them into one number.

### 6.3 Validation

A mapping is **validated** only when every one of these holds:

1. class A residual per axis within tolerance (dispatch fidelity confirmed),
2. each sample's predicted CSS coordinate lands inside its intended target,
3. `scaleX` and `scaleY` agree within tolerance across samples,
4. the geometry signature was stable across all samples (§10),
5. at least the sample minimum was reached.

Anything less is reported as `unvalidated` with the reason, and **cannot be applied**. An unvalidated mapping is never promoted.

### 6.4 Confidence

Derived, not asserted. Reported as `high` / `moderate` / `low` with the reason that produced it:

- `high` — validated, samples at or above the minimum, per-axis residuals within tolerance, geometry signature stable, class A clean, class B cross-checked against the page's own numbers.
- `moderate` — validated with fewer samples, or one axis cross-check unavailable, or a stale-but-unchanged geometry signature.
- `low` — unvalidated, or measured from a single sample, or class B geometry unavailable (only the configured setting in play).

Confidence travels with the mapping and is re-reported whenever that mapping is used.

---

## 7. Isolated tab and isolated execution unit

### 7.1 The tab

Calibration runs in a tab Moriarty opened for itself. Requirements:

- opened through the existing `open()` with `preserveFocus: true` and `background: true` as far as the host permits;
- never the user's tab: the measured `open()` already refuses a handle already registered;
- the user's application is never navigated, refreshed or clicked;
- the calibration tab is closed at the end of a run unless `keepTab` is requested, and closing it must not affect any other tab;
- authentication and tab identity of user tabs are untouched.

Whether a background/hidden tab renders and reports geometry is a **host property, not a claim**. Stage 2 already established that this host closes a session per operation and re-applies emulation. If the calibration tab cannot be measured while hidden, calibration reports that it cannot measure it — it does not force offscreen rendering.

### 7.2 The execution unit

Calibration is an execution unit distinct from the parent operation. The requirements below are mandatory; §15 makes them explicit.

---

## 8. Evidence integration

- Each calibration run records **one** observation with `toolName: "browser.calibrate"` through the existing recording path, with its own `observationId`, `executionId` and `requestId`, and the compact result as its bounded summary.
- Calibration intermediates — each per-sample click, each telemetry read, each speculative candidate, each image — are recorded as observations carrying a **calibration scope marker** and `intermediate: true`. They are retained for diagnostics but **never projected into the parent's context** (§15.4).
- The applied mapping is retained as evidence keyed by its geometry signature and the capture `contentHash` it was validated against, so a later stage can address it by UUID and content hash through the existing store, without the mapping living in conversational memory.
- Redaction (`redactEvidence`) applies to calibration evidence like every other observation.
- `query_evidence` must not answer a calibration-intermediate observation into a parent request. Stage 5 implements and tests this.

---

## 9. Result contract

`browser_calibration` result, returned to the parent operation **in compact form only**:

```
{
  ok: true,
  resultType: "browser_calibration",
  result: {
    tabId, mode, executed,
    accuracy: {
      cdpInput:      { measured: true|false, residualX, residualY, samples, basis, note },
      transform:     { measured: true|false, residualX, residualY, samples, basis, note },
      visualTargeting:{ measured: true|false, hits, misses, samples, basis, note }
    },
    mapping: {
      scaleX, scaleY, offsetX, offsetY,
      perAxis: { x: {…}, y: {…} },
      anisotropic: boolean,
      validated: boolean, validationReason,
      confidence: "high"|"moderate"|"low", confidenceReason,
      provenance: "measured_geometry"|"measured_telemetry"|"configured_fallback"|"unvalidated",
      geometrySignature, validFrom, validTo
    },
    measuredError: { maxAbsPxX, maxAbsPxY, rmsPx },
    samples: <count only, never per-sample detail>,
    applied: boolean, applyNote,
    proposedSetting: <the factor and its direction, as a proposal only>,
    stale: boolean, staleNote,
    guidance: <actionable next step>,
    observationId, evidenceIds
  }
}
```

Rules:

- `samples` is a **count**, never per-sample content: intermediates stay in evidence, not in the returned result.
- `proposedSetting` states the direction explicitly in conventional display-scaling semantics — image pixels per CSS pixel, where `1` is 100% scaling and `2` is 200% — so the maintainer can confirm it; it is a proposal, never a write. A calibration result proposes the same semantics as `moriarty.browser.coordinateScaleFactor` and never a reciprocal of it.
- `provenance` names what supplied the mapping, using the existing `BrowserCoordinateMappingSource` vocabulary extended with `measured_geometry`, `measured_telemetry` and `unvalidated`.
- A failure reports the capability that failed by name (`CAPABILITY_UNAVAILABLE` naming the CDP verb), never a generic error.

---

## 10. Invalidation and revalidation

The mapping carries a **geometry signature**:

```
{ cssWidth, cssHeight, deviceScaleFactor, deliveredWidth, deliveredHeight,
  emulated, visualViewportOffsetX, visualViewportOffsetY, pageReportedDpr, pageReportedViewport }
```

- Any change to any component **invalidates** the mapping: it becomes `stale`, reported as such, and cannot be applied until revalidated.
- Changes that invalidate: a viewport resize, a device-scale-factor change, an emulation apply or clear, a navigation, a zoom change, an image-delivery resize, a scroll-offset change that alters the mapping's origin.
- Revalidation is a bounded re-run (class A + class B, ≤ the sample bound). It is not automatic and not free: it costs a bounded command sequence, and the plan states that cost rather than hiding it.
- Invalidation interacts with the existing `staleGeometry` check: the existing check reports staleness against the newest capture; calibration staleness is reported against the geometry signature. Both are reported, and neither silently absorbs.
- The **last validated mapping is never replaced by a failed revalidation.** A failed run leaves the previous validated mapping in place, marked with its own (now stale) signature, and reports that it is stale.

---

## 11. Settings, and never overwriting the configured fallback

- `moriarty.browser.coordinateScaleFactor` remains machine-scoped, default `0`, and is **never written by calibration** — not by `apply`, not by a UI control, not by an automatic path.
- Calibration's own mapping store is the authoritative per-tab source while it is valid and fresh, and it takes precedence over the configured setting **for that tab only**, with `provenance` reporting which supplied it — the same reported-preference rule the existing `resolveSupplied` already enforces (measured over configured).
- When calibration's mapping is stale, invalid or reset, the existing preference order applies unchanged: measured capture → configured fallback → refusal.
- The proposal path is explicit: calibration reports the factor it measured, its direction, what was measured, and what the maintainer would have to change. The maintainer chooses.

---

## 12. Actionable guidance

Guidance is required whenever mapping is unavailable or suspected invalid, and must name a next action rather than describe a problem:

| Situation | Guidance returned |
|---|---|
| no mapping, no capture, no configured setting | "Capture with `browser.screenshot()` first, or set `moriarty.browser.coordinateScaleFactor`; or run `browser.calibrate()` to measure one." |
| mapping stale by geometry change | "The mapping is from older geometry (`staleNote`); re-run `browser.calibrate()` to revalidate, or re-capture." |
| mapping unvalidated | "Measured but not validated (`validationReason`); it cannot be applied. Re-run with more samples, or fix the class-A residual first." |
| class A residual nonzero | "Dispatch fidelity is off by `residualX/residualY` at CSS coordinates. This is not a mapping problem; do not correct the mapping for it." |
| axes disagree | "`scaleX` and `scaleY` differ beyond tolerance; the mapping is anisotropic and is reported, not averaged." |
| inconsistent interaction results | "Run `browser.calibrate()` in diagnostic mode; it separates transport error from mapping error before you retry." |
| hidden tab cannot be measured | "The tab cannot be measured while hidden; this host's offscreen rendering is unclaimed. Report it, do not force it." |

---

## 13. Hierarchical manuals and discovery

- `browser.man()` gains the `calibrate` method entry with its purpose, parameters and result contract.
- A `browser_calibration` result manual is registered, so `browser.calibrate().man()` and `.query()` / `.grep()` work through the existing discovery chain.
- The parameter vocabulary states, for `apply` / `inspect` / `reset` / `targets`, what each does and that `apply` requires approval.
- The existing coordinate manuals state that calibration is the way to obtain a mapping when targeting is suspect, and that the model performs no arithmetic in either case — consistent with §9.6 of the implementation progress record.

---

## 14. The future UI control invokes the same implementation

The planned UI control (§10 of the implementation progress record) must **call the same `browser.calibrate()` implementation** — the same handler, the same result contract, the same evidence recording. It adds no second calibration subsystem, no separate measurement code and no separate result shape.

Consequences that bind the implementation:

- the handler must be callable from both a tool dispatch and a UI command with the same arguments;
- the UI control may only surface what the result contract already carries (measured error, confidence, proposal), never recompute it;
- the UI control's "apply" action must go through the same approval wiring as `apply:true`;
- the UI control must not write the setting either (§11).

This is documented, **not implemented** in this assignment.

---

## 15. MANDATORY: browser context isolation

> **This is an architectural requirement, not an instruction.** Isolation is enforced by code at an explicit execution boundary. A prompt telling the model to forget the calibration discussion is not acceptable and does not satisfy this section. Any stage that implements only prompt-level isolation fails.

### 15.1 The boundary

The parent operation is **suspended at the tool boundary**. Calibration runs as a detached execution unit:

1. Its own operation identity, created **outside** the parent's `AsyncLocalStorage` store, so `OperationLifecycle.contextOperationId()` never reports the parent's operation for calibration work, and the parent's terminal event is unaffected.
2. Its own `AbortController`, linked to the parent's signal for cancellation, but with its failure **not** propagated into the parent's `operationState` / terminal record.
3. Its own minimal inference sub-context: a fresh message list containing only the calibration task statement, the images it must judge, and the target descriptions. **Zero parent conversation messages, zero parent tool steps, zero parent TODO or evidence projections.**
4. A return value of **only the compact structured result** (§9).

Because the parent's message list is never mutated by calibration, there is no path by which calibration content reaches the parent's context. That is the enforcement, and it is structural.

### 15.2 Deterministic by default

The default path performs **no inference at all**: classes A and B are measured and calculated inside the tool implementation (§5, §6). Model-assisted visual calibration (§15.3) is the only path that touches a model, and it runs only when deterministic measurement cannot produce a validated mapping, or when class C is explicitly requested.

### 15.3 The isolated, temporary inference context

Where model-assisted calibration is necessary:

- a **temporary** context built by the browser subsystem, not by the conversation;
- bounded to a stated number of requests (default 3), a duration bound, and at most 1 retry;
- each request carries only the current target, its image and the candidate question;
- nothing from a previous calibration run is carried over;
- the sub-context is discarded when the run ends, and its images are retained as evidence, never as parent context.

### 15.4 The four sinks that must be blocked

Calibration intermediate content must not enter:

| Sink | Enforcement point | Requirement |
|---|---|---|
| parent-context summaries | the summary builder over `ToolStep` / message assembly | calibration steps are recorded with their own operation id and are excluded from parent summaries |
| compaction | `src/extension/context/projector.ts` (`SegmentDecision`) and `src/extension/context/strategies.ts` | a calibration-intermediate segment resolves to `removed` always; it is never `kept`, `reference` or `compact_reference` |
| operational-state reconstruction | the path Stage 0 must locate | calibration intermediates are excluded from reconstructed operational state |
| automatic context retrieval | `query_evidence` / `storedResultAnswerer` / `renderRecentObservations` | a calibration-intermediate observation is never answered into a parent request; it stays retrievable only by an explicit diagnostic request |

Stage 5 tests each of the four with a real run, asserting the parent context is unchanged.

### 15.5 What must not enter the parent context

Calibration screenshots, intermediate tool calls, speculative reasoning, failed targeting attempts and obsolete coordinate transformations. Each is named here because each is a plausible leak, and each is asserted absent in the Stage 5 tests.

### 15.6 Retained separately

Calibration evidence and diagnostics are retained in the existing evidence system with their own operation and observation identities (§8), so diagnostics remain available without ever entering the parent conversation.

### 15.7 Bounded inference, duration and retry

Explicit bounds, enforced in code: request count, per-request output bound, total duration bound, retry count. A bound exceeded ends the run with a reported reason, never silently.

### 15.8 No recursive calibration

- A calibration run must not invoke calibration.
- Re-entrancy is refused: a second calibration for the same tab while one is running is refused as recursive, naming the running one.
- Depth is bounded to 1 nested calibration; a deeper request is refused.
- `registerMethod` already refuses a duplicate method name, so the method cannot be re-registered into a recursive path.

### 15.9 Cancellation and failure safety

- Parent cancellation aborts the calibration run through the linked signal; the run releases any held mouse or key (the existing `withPageSession` `finally` already guarantees this) and closes its own session.
- A failed calibration does not corrupt the parent operation: its failure is reported in the calibration result and recorded as a failed calibration observation, never as a parent failure.
- **The last validated mapping is not replaced by a failed run** (§10). The mapping store is only mutated on a validated `apply`.

### 15.10 Resuming without invalidating the provider context cache

- The parent resumes with its conversation unchanged, byte for byte, so prompt continuity holds and the existing prompt-continuity diagnostics should show it.
- The provider capacity cache (`serverProbeOf` in `src/extension/inference/context-window.ts`, cached per provider for `KEEP_CONFIRMED_MS` / `KEEP_UNCONFIRMED_MS`) is **read, not invalidated**: calibration must not cause a re-probe, and must not alter the parent's cached capacity.
- Any invalidation that calibration does cause must be reported rather than assumed away.

### 15.11 Authoritative transformation stays in the browser subsystem

The authoritative coordinate transformation lives in `NativeBrowserAdapter` and its capture/calibration records — **not in conversational memory**. A model may be told the mapping exists and how confident it is; it never holds, restates or recomputes the transformation. This is the same rule §9.2 of the implementation progress record already established for the conversion itself.

---

## 16. Test plan (resource-bounded standalone tests)

All tests standalone under the repository-local harness, resource-bounded, no live equipment, simulated protocol tests distinguished from runtime verification.

Required coverage:

1. exact tab and CDP session routing for the calibration tab, and that no user tab receives input or navigation;
2. mouse event sequencing and per-axis residual measurement (class A), including a clean run and a nonzero-residual run;
3. per-axis scale and offset derivation (class B), including anisotropic axes reported rather than averaged;
4. offset reported as measured zero, never assumed zero;
5. validation gating: an unvalidated mapping cannot be applied;
6. confidence derivation and its reason;
7. diagnostic / apply / inspect / reset modes and their exact write effects;
8. invalid arguments and closed-tab handling;
9. authorization enforcement: diagnostic needs no approval, `apply:true` is refused without approval wiring;
10. unsupported CDP methods reported by verb;
11. geometry-signature invalidation and revalidation, including emulation apply/clear and delivery resize;
12. the last validated mapping surviving a failed revalidation;
13. **isolation:** parent conversation unchanged across a calibration run; no calibration intermediate in parent summaries, compaction, operational-state reconstruction or automatic retrieval; class-C path runs in an isolated sub-context;
14. recursion refusal and re-entrancy refusal;
15. cancellation leaving no held button or key and not corrupting parent state;
16. the provider capacity cache not invalidated by calibration;
17. `browser.calibrate()` never writing `moriarty.browser.coordinateScaleFactor`;
18. preservation of every existing browser operation (the existing 45 browser tests must still pass unchanged).

Runtime verification against a real VSCodium tab is separate and must be labelled as such; it is never claimed from simulated tests.

---

## 17. Stage breakdown

### Stage 0 — Tree audit (read-only)
Locate by symbol name: the parent message-assembly path in `src/extension/chat/index.ts`; the operational-state reconstruction path; any existing segment scope class. Confirm every symbol this plan cites in §2 still exists. Record the measurements. **Changes no source.**

### Stage 1 — Calibration page fixture and target model
Add the calibration page fixture and its deterministic target model. No adapter change. Tests: target geometry, telemetry read-back, persistence across navigation.

### Stage 2 — Classes A and B, deterministic
Measurement and per-axis calculation with independent validation. Additive methods on the adapter; no redesign of `resolveSupplied`. Tests 1–6, 11, 17, 18.

### Stage 3 — Class C behind the isolation boundary
The detached execution unit, the isolated sub-context, bounded inference, recursion guard, cancellation safety. Tests 13–16. **This stage depends on Stage 0 naming the four sinks.**

### Stage 4 — Result contract, apply/inspect/reset, invalidation
The `browser_calibration` contract, the calibration store, geometry-signature invalidation, guidance catalogue. Tests 5–9, 12.

### Stage 5 — Evidence integration and manuals
Observation recording with scope markers, retrieval/compaction/summary exclusion, manuals and vocabulary. Tests 13, 18.

### Stage 6 — UI control invoking the same implementation
Documented design only unless the maintainer asks for it in a later assignment; it must call the Stage 4 handler and never write the setting.

---

## 18. Open questions and host limitations (unclaimed until evidenced)

- Whether a background/hidden tab renders and reports geometry on this host: **unclaimed**.
- Whether emulation survives a closed session: this host closes a session per operation; the adapter re-applies and reports rather than assuming.
- Whether the delivery pipeline resizes images: reported by the pipeline, never assumed; `captureObservations` host wiring is **not in place yet** (§2).
- Whether the page's own DPR/viewport reporting agrees with the host's: measured in Stage 2, not assumed.
- Class C's value on this host: the live run demonstrated CSS-space pointer accuracy at DPR 1.80 with zero offset, which is class A/B evidence, **not** class C evidence.

---

## 19. Delivery rules for whichever stage is executed

1. Run focused tests first, then the full suite, with actual exit codes and counts.
2. `npx tsc -p . --noEmit` and the repository lint gate must be clean for the files touched.
3. No version numbers change.
4. Commit to `feature/native-integrated-browser-investigation`, push, and verify the remote ref with `git ls-remote origin`.
5. Package with `./moriarty-build` only when the stage changes shipped runtime code.
6. **Stop for maintainer acceptance before merging.**

---

**This document is a plan. Nothing in it has been implemented.**