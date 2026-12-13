/**
 * The browser tool's model-facing information exposure policy.
 *
 * The objective is not to conceal browser failures. It is to stop a *successful* browser
 * operation from continuously teaching the model about implementation details it has no
 * reason to consider: scaling factors, reciprocal multipliers, device pixel ratios, conversion
 * formulas, resolved CSS coordinates, mapping provenance and repetitive conversion
 * instructions. Those details caused unnecessary reasoning, speculative arithmetic and
 * context contamination in live use, while the conversion itself is already correct and
 * performed internally by Moriarty.
 *
 * The policy has two sides and both are mandatory:
 *
 * 1. **Reduction at the tool boundary.** The adapter keeps returning complete metadata, so the
 *    CDP transport and coordinate conversion are unchanged; only what crosses into the model's
 *    textual context is reduced here. `ToolResult.output` is the payload the loop serialises
 *    (`toolResultMessage` in text mode, the native tool-message content in native mode), so this
 *    is the single point where browser metadata becomes model-facing text.
 * 2. **A reusable guard for the other sinks.** `redactImplementationDetails` is applied to any
 *    model-facing rendering, so retained evidence, automatic retrieval, context compaction and
 *    operational-state reconstruction cannot inadvertently reintroduce a hidden detail. Retention
 *    is untouched: complete conversion metadata stays in the adapter's own records and is exposed
 *    only through the explicitly requested diagnostics method.
 *
 * Failures stay visible. An invalid argument, an unavailable capability, a closed tab and an
 * unresolvable coordinate mapping are all reported precisely; what changes is that the recovery
 * points at a fresh observation or calibration instead of at arithmetic the model would perform.
 */
import type { BrowserCalibrationResult } from "./types"

/** Field names whose value is an implementation detail of the coordinate pipeline and must never
 * reach the model's textual context. Matching is by key name, at any nesting depth. */
export const HIDDEN_DETAIL_KEYS: readonly string[] = [
  // Conversion mathematics and its provenance.
  "scale",
  "scaleFactor",
  "configuredScaleFactor",
  "pixelsPerCssX",
  "pixelsPerCssY",
  "cssPerImageX",
  "cssPerImageY",
  "deviceScaleFactor",
  "devicePixelRatio",
  "basis",
  "source",
  "mappingSource",
  "scrollPointSource",
  // Resolved coordinates the model has no reason to see, because it never computes them.
  "css",
  "resolved",
  "resolvedCoordinates",
  "dragStartCoordinates",
  // Prose that teaches the conversion.
  "note",
  "notes",
  "coordinateNote",
  "staleNote",
  // Deliberately NOT hidden: howToTarget is the concise targeting instruction the manuals must
  // carry. It says what to send, never how it is converted.
  "imageSpace",
  "deliveredResize",
  "conversion"
]

/** The hidden keys as a set, for exact comparisons at any depth. */
const HIDDEN = new Set(HIDDEN_DETAIL_KEYS)

/** Whether a field name is a hidden implementation detail. */
export const isHiddenDetail = (key: string): boolean => HIDDEN.has(key)

/** What a coordinate-based input tells the model: what happened, not how it was converted. */
export interface ModelFacingInput {
  tabId: string
  /** Which surface served the operation. */
  mode: string
  /** The dispatched event names in order, so a sequence can be confirmed without its parameters. */
  events: string[]
  button?: string
  clickCount?: number
  modifiers?: string[]
  deltaX?: number
  deltaY?: number
  /** Characters entered by a text insertion; the text itself is never here. */
  characters?: number
  key?: string
  /** Set when the mapping this operation used is stale, with the recovery it implies. */
  geometryStale?: boolean
  /** What to do about staleness, stated without any conversion arithmetic. */
  recovery?: string
}

/** The compact, model-facing shape of one adapter input result. Every conversion detail is
 * dropped; nothing about the failure of the operation is dropped. */
export const modelFacingInput = (result: {
  tabId: string
  mode: string
  events: string[]
  button?: string
  clickCount?: number
  modifiers?: string[]
  deltaX?: number
  deltaY?: number
  characters?: number
  key?: string
  stale?: boolean
  staleNote?: string
}): ModelFacingInput => ({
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
  ...(result.stale === true
    ? {
        geometryStale: true,
        recovery: "The mapping this operation used came from older page geometry. Take a fresh browser.screenshot() and target its pixels; do not compute coordinates."
      }
    : {})
})

/** What a screenshot tells the model: the image, its identity, and how to target it — never the
 * mapping behind the conversion. `captureHash` stays, because citing the capture is what keeps a
 * coordinate associated with the image it came from. */
export interface ModelFacingScreenshot {
  contentHash: string
  /** The same identity under the name an input coordinate cites, so existing callers that pass
   *  captureHash keep working unchanged. */
  captureHash: string
  byteLength: number
  mimeType: string
  mode: string
  tabId: string
  url: string
  /** How to target the image, in one sentence and without any arithmetic. */
  howToTarget: string
  /** Set when this capture carries no measurable mapping, so targeting needs another route. */
  unmeasured?: boolean
  recovery?: string
}

/** The compact, model-facing shape of one capture. The measured geometry is retained by the
 * adapter and served only on request; the model receives the image and its identity. */
export const modelFacingScreenshot = (captured: {
  contentHash: string
  byteLength: number
  mimeType: string
  mode: string
  tabId: string
  url: string
  measured?: boolean
}): ModelFacingScreenshot => ({
  contentHash: captured.contentHash,
  captureHash: captured.contentHash,
  byteLength: captured.byteLength,
  mimeType: captured.mimeType,
  mode: captured.mode,
  tabId: captured.tabId,
  url: captured.url,
  howToTarget: "Target something you see by sending the pixel position you see in this image as x and y. Moriarty converts internally, so perform no arithmetic.",
  ...(captured.measured === false
    ? {
        unmeasured: true,
        recovery: "This capture reports no measurable mapping, so its pixels cannot be targeted. Re-capture over a page session that reports geometry, or target the element another way."
      }
    : {})
})

/** The recovery a model gets when an image-space coordinate cannot be resolved at all: a route to
 * observation or calibration, never the arithmetic that would replace it. */
export const UNRESOLVABLE_MAPPING_RECOVERY =
  "This tab has no usable coordinate mapping. Take a fresh browser.screenshot() to establish one. If targeting is still inaccurate, browser.man() describes the calibration route."

/** What an inspection tells the model: matched elements with their references, never traversal
 *  internals, pixel ratios or conversion detail. Geometry and styles appear only when the
 *  inspect call explicitly requested them — frontend development measurements, which are
 *  distinct from exposing coordinate-conversion internals. */
export interface ModelFacingElement {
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
  inViewport: boolean
  geometry?: object
  styles?: Record<string, string>
}

export interface ModelFacingInspect {
  tabId: string
  url: string
  title?: string
  matched: number
  truncated?: boolean
  /** The CSS viewport the page reported; dimensions only, never the pixel ratio. */
  viewport?: { width?: number; height?: number }
  elements: ModelFacingElement[]
  howToInteract: string
  selectorError?: string
}

/** One raw inspected element as the adapter returned it; reduced to the model-facing shape. */
export interface RawInspectedElement {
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
  inViewport: boolean
  geometry?: object
  styles?: Record<string, string>
}

export const modelFacingInspect = (result: {
  tabId: string
  url: string
  title?: string
  viewport?: { width?: number; height?: number; devicePixelRatio?: number }
  elements: RawInspectedElement[]
  matched: number
  truncated?: boolean
  selectorError?: string
}): ModelFacingInspect => ({
  tabId: result.tabId,
  url: result.url,
  ...(result.title ? { title: result.title } : {}),
  ...(result.viewport?.width !== undefined || result.viewport?.height !== undefined
    ? { viewport: { ...(result.viewport.width !== undefined ? { width: result.viewport.width } : {}), ...(result.viewport.height !== undefined ? { height: result.viewport.height } : {}) } }
    : {}),
  matched: result.matched,
  ...(result.truncated === true ? { truncated: true } : {}),
  ...(result.selectorError !== undefined ? { selectorError: result.selectorError } : {}),
  elements: result.elements.map((element) => ({
    ref: element.ref,
    tag: element.tag,
    ...(element.id !== undefined ? { id: element.id } : {}),
    ...(element.classes !== undefined ? { classes: element.classes } : {}),
    ...(element.text !== undefined ? { text: element.text } : {}),
    ...(element.role !== undefined ? { role: element.role } : {}),
    interactive: element.interactive,
    disabled: element.disabled,
    visible: element.visible,
    inViewport: element.inViewport,
    ...(element.ariaLabel !== undefined ? { ariaLabel: element.ariaLabel } : {}),
    ...(element.geometry !== undefined ? { geometry: element.geometry } : {}),
    ...(element.styles !== undefined ? { styles: element.styles } : {})
  })),
  howToInteract: "Reference an inspected element by its ref in browser.click or browser.move; Moriarty resolves a validated interaction point internally."
})

/** What a console observation tells the model: the captured entries and when collection began.
 *  The CDP source name travels as `origin`, never as a field name the exposure policy hides. */
export interface ModelFacingConsoleEntry {
  kind: string
  level: string
  origin?: string
  text: string
  url?: string
}

export interface ModelFacingConsole {
  tabId: string
  collectingSince: string
  retained: number
  entries: ModelFacingConsoleEntry[]
  truncated?: boolean
  /** The honest collection window: earlier messages were never captured and are not claimed. */
  collection: string
}

export const modelFacingConsole = (result: {
  tabId: string
  collectingSince: string
  retained: number
  entries: Array<{ kind: string; level: string; origin?: string; text: string; url?: string }>
  truncated?: boolean
}): ModelFacingConsole => ({
  tabId: result.tabId,
  collectingSince: result.collectingSince,
  retained: result.retained,
  ...(result.truncated === true ? { truncated: true } : {}),
  entries: result.entries.map((entry) => ({
    kind: entry.kind,
    level: entry.level,
    ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
    text: entry.text.slice(0, 500),
    ...(entry.url !== undefined ? { url: entry.url } : {})
  })),
  collection: `Captured since ${result.collectingSince}; messages emitted before that were never captured and are not claimed.`
})

/** What a calibration run tells the model: the three accuracy classes as measured flags and
 *  residuals, validation, confidence, the proposal and the guidance — never the raw per-axis
 *  mapping numbers or any conversion mathematics. The complete mapping stays retained and is
 *  served only by an explicit diagnostic request, under this same policy. */
export interface ModelFacingCalibration {
  tabId: string
  executed: boolean
  accuracy: {
    cdpInput: { measured: boolean; samples: number; residualX?: number; residualY?: number }
    transform: { measured: boolean; samples: number; residualX?: number; residualY?: number }
    visualTargeting: { measured: boolean; samples: number; hits?: number; misses?: number }
  }
  measuredError?: { maxAbsPxX: number; maxAbsPxY: number; rmsPx: number }
  /** Sample count only; per-sample detail stays in retained evidence. */
  samples: number
  applied: boolean
  applyNote?: string
  /** True when persistent coordinate divergence was detected and the tab's mapping invalidated. */
  invalidated?: boolean
  /** True when the tab's host input surface must be reopened before its coordinates are trusted. */
  reopenRequired?: boolean
  /** What the divergence was and what invalidation did, when detected. */
  divergenceNote?: string
  /** The measured factor as a proposal in conventional display-scaling semantics; never written. */
  proposedSetting?: { factor: number; semantics: string }
  /** The retained mapping's summary: validation, confidence and geometry — never its scale numbers. */
  mapping?: { validated: boolean; confidence: string; anisotropic: boolean; validFrom: string; geometry: { cssWidth: number; cssHeight: number; deliveredWidth?: number; deliveredHeight?: number } }
  guidance: string
  reset?: boolean
}

export const modelFacingCalibrate = (result: BrowserCalibrationResult): ModelFacingCalibration => ({
  tabId: result.tabId,
  executed: result.executed,
  accuracy: {
    cdpInput: {
      measured: result.accuracy.cdpInput.measured,
      samples: result.accuracy.cdpInput.samples,
      ...(result.accuracy.cdpInput.residualX !== undefined ? { residualX: result.accuracy.cdpInput.residualX } : {}),
      ...(result.accuracy.cdpInput.residualY !== undefined ? { residualY: result.accuracy.cdpInput.residualY } : {})
    },
    transform: {
      measured: result.accuracy.transform.measured,
      samples: result.accuracy.transform.measured ? 1 : 0,
      ...(result.accuracy.transform.residualX !== undefined ? { residualX: result.accuracy.transform.residualX } : {}),
      ...(result.accuracy.transform.residualY !== undefined ? { residualY: result.accuracy.transform.residualY } : {})
    },
    visualTargeting: {
      measured: result.accuracy.visualTargeting.measured,
      samples: result.accuracy.visualTargeting.samples,
      ...(result.accuracy.visualTargeting.hits !== undefined ? { hits: result.accuracy.visualTargeting.hits } : {}),
      ...(result.accuracy.visualTargeting.misses !== undefined ? { misses: result.accuracy.visualTargeting.misses } : {})
    }
  },
  ...(result.measuredError !== undefined ? { measuredError: result.measuredError } : {}),
  samples: result.samples,
  applied: result.applied,
  ...(result.applyNote !== undefined ? { applyNote: result.applyNote } : {}),
  ...(result.invalidated === true ? { invalidated: true } : {}),
  ...(result.reopenRequired === true ? { reopenRequired: true } : {}),
  ...(result.divergenceNote !== undefined ? { divergenceNote: result.divergenceNote } : {}),
  ...(result.proposedSetting !== undefined ? { proposedSetting: result.proposedSetting } : {}),
  ...(result.mapping !== undefined
    ? {
        mapping: {
          validated: result.mapping.validated,
          confidence: result.mapping.confidence,
          anisotropic: result.mapping.anisotropic,
          validFrom: result.mapping.validFrom,
          geometry: {
            cssWidth: result.mapping.geometrySignature.cssWidth,
            cssHeight: result.mapping.geometrySignature.cssHeight,
            ...(result.mapping.geometrySignature.deliveredWidth !== undefined ? { deliveredWidth: result.mapping.geometrySignature.deliveredWidth } : {}),
            ...(result.mapping.geometrySignature.deliveredHeight !== undefined ? { deliveredHeight: result.mapping.geometrySignature.deliveredHeight } : {})
          }
        }
      }
    : {}),
  guidance: result.guidance,
  ...(result.reset === true ? { reset: true } : {})
})

/** The recovery an image-space targeting refusal carries: a fresh observation, never arithmetic. */
export const STALE_TARGETING_RECOVERY =
  "The coordinates came from older page geometry or an older capture. Take a fresh browser.screenshot() and target its pixels; do not reuse coordinates from an earlier observation."

/** Remove every hidden implementation detail from one model-facing payload.
 *
 * Applied to structured payloads at the tool boundary and available to any model-facing
 * rendering, so a retained body, a retrieval answer, a compaction reference or a reconstructed
 * operational state cannot reintroduce a detail the boundary already withheld. It operates on
 * parsed structures: a payload that is not JSON is returned unchanged rather than mangled, and
 * the result is bounded so a guard cannot inflate a body. */
export const redactImplementationDetails = (payload: unknown, maxChars = 20000): string => {
  const scrubbed = scrub(payload)
  const text = typeof scrubbed === "string" ? scrubbed : JSON.stringify(scrubbed ?? null)
  return text.length > maxChars ? `${text.slice(0, maxChars)}… [bounded]` : text
}

/** Recursively drop hidden keys from a value, leaving everything else exactly as it was. */
const scrub = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(scrub)
  if (!value || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isHiddenDetail(key)) continue
    out[key] = scrub(entry)
  }
  return out
}