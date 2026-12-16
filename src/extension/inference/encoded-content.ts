/**
 * Encoded and structured payloads inside a model stream.
 *
 * A Base64 image, a data URI or an Atom Balm Escape literal is data, not
 * deliberation. The characters inside one say nothing about whether the model
 * is looping, so they stay out of linguistic repetition analysis while the
 * prose around them is still read.
 *
 * Recognition follows the payload's own authoritative boundary first — a `data:`
 * marker or an ABE delimiter pair — and only then the structure of a Base64 run:
 * trailing padding, or an aligned mixed-case alphabet that is not a hex digest.
 * Length alone is never evidence, so a long identifier, a hash or a path stays
 * prose and remains readable for repetition. Boundaries and an unfinished run are
 * remembered across streamed chunks, so a payload split between two chunks is
 * still read as one region. Nothing here alters the characters it reads.
 */
import { ABE_PAIRS } from "../tools/abe"

/** Every ABE delimiter pair, as an authoritative structured-content boundary. */
const ABE_DELIMITERS: ReadonlyArray<readonly [string, string]> = Object.values(ABE_PAIRS)

export type EncodedRegionKind = "data-uri" | "base64-run" | "abe-literal"

export interface EncodedRegion
{
  kind: EncodedRegionKind
  /** Absolute character offsets in the channel stream, half-open. */
  start: number
  end: number
}

export interface StreamSegment
{
  /** Natural-language text, exactly as it arrived. */
  text: string
  /** Its absolute start offset in the channel stream. */
  start: number
}

export interface StreamScan
{
  /** The linguistic pieces of this chunk, in stream order. */
  segments: StreamSegment[]
  /** The encoded regions closed by this chunk, in stream order. */
  regions: EncodedRegion[]
  /** Characters of this chunk kept out of the linguistic analysis. */
  excludedChars: number
}

/** Characters a Base64 payload is made of; `=` is its trailing padding. */
const BASE64_CHARACTER = /[A-Za-z0-9+/=]/
/** A run may only begin with a Base64 character, never with padding. */
const BASE64_START = /[A-Za-z0-9+/]/

/** Shortest run that may be read as data once it carries structural evidence. */
export const MIN_BASE64_RUN_CHARS = 48
/** Longest media type a `data:` marker may carry before its Base64 body. */
const MAX_MEDIA_TYPE_CHARS = 128
const DATA_URI_PREFIX = "data:"
const BASE64_MARKER = ";base64,"
/** Marker prefixes a chunk may end inside, so the marker completes later. */
const MARKER_PREFIXES = [DATA_URI_PREFIX, BASE64_MARKER, ...ABE_DELIMITERS.map(([open]) => open)]
/** A run made only of hex digits: a digest or an identifier, never image payload. */
const HEX_ONLY = /^[0-9a-fA-F]+$/

interface OpenRun
{
  /** Absolute offset where the run began, carried across chunk boundaries. */
  start: number
  /** True when an authoritative marker opened it, so its structure does not matter. */
  authoritative: boolean
  /** Characters accumulated so far, carried across chunk boundaries. */
  chars: number
  hasUpper: boolean
  hasLower: boolean
  /** Every character so far is a hex digit. */
  hexOnly: boolean
  /** Trailing `=` characters: Base64 padding, which prose never carries. */
  padding: number
}

/**
 * Whether an accumulated run is Base64 data. Structural evidence only: an
 * authoritative marker, Base64 padding, or an aligned run whose alphabet is
 * mixed-case and is not a hex digest. A hash, an identifier, a path segment and
 * a long single-case token carry none of those, so they stay as prose and
 * remain readable for linguistic repetition.
 */
export const isEncodedRun = (run: OpenRun): boolean =>
{
  if (run.authoritative) return true
  if (run.padding > 0) return true
  if (run.chars % 4 !== 0) return false
  if (run.hexOnly) return false
  return run.hasUpper && run.hasLower
}

const emptyRun = (start: number, authoritative: boolean): OpenRun =>
  ({ start, authoritative, chars: 0, hasUpper: false, hasLower: false, hexOnly: true, padding: 0 })

/**
 * Splits each streamed chunk into linguistic segments and encoded regions.
 * One instance follows one channel of one stream.
 *
 * `withholdChars` is the ground a run must cover before its characters stop being
 * analysed. The caller asks for at least this detector's shortest reportable
 * repetition, so a run cannot grow into a detection before it is read as data.
 */
export class IncrementalEncodedContentScanner
{
  /** The Base64 run currently open, carried across chunk boundaries. */
  private run: OpenRun | undefined
  /** An ABE literal whose closing delimiter has not arrived. */
  private openLiteral: { start: number; close: string } | undefined
  /** Characters at the end of the last chunk that may still complete a marker. */
  private held: { text: string; start: number } | undefined

  public constructor(private readonly withholdChars: number = MIN_BASE64_RUN_CHARS)
  {}

  public reset(): void
  {
    this.run = undefined
    this.openLiteral = undefined
    this.held = undefined
  }

  /** `base` is the absolute offset of `text` in the channel stream. */
  public scan(text: string, base: number): StreamScan
  {
    const carried = this.held?.text ?? ""
    const absoluteStart = this.held?.start ?? base
    const combined = `${carried}${text}`
    const segments: StreamSegment[] = []
    const regions: EncodedRegion[] = []
    this.held = undefined
    let proseStart = 0
    let index = 0
    const threshold = Math.max(1, this.withholdChars)
    // A chunk may end inside a marker; those characters wait for the next one.
    const waiting = unfinishedMarkerLength(combined)
    const limit = combined.length - waiting

    const flushProse = (until: number): void =>
    {
      if (until > proseStart) segments.push({ text: combined.slice(proseStart, until), start: absoluteStart + proseStart })
      proseStart = until
    }
    /** Folds one character into the open run's structural record. */
    const accumulateRun = (character: string): void =>
    {
      const run = this.run
      if (!run) return
      run.chars++
      if (character >= "A" && character <= "Z") run.hasUpper = true
      if (character >= "a" && character <= "z") run.hasLower = true
      if (character >= "0" && character <= "9") run.hexOnly = false
      if (character !== "=" && !/[0-9a-fA-F]/.test(character)) run.hexOnly = false
      run.padding = character === "=" ? run.padding + 1 : 0
    }
    /** Ends the open run, records it when it is data, and says whether it was. */
    const settleRun = (end: number): boolean =>
    {
      const run = this.run
      this.run = undefined
      if (!run) return false
      if (!run.authoritative && (!isEncodedRun(run) || end - run.start < threshold)) return false
      regions.push({ kind: run.authoritative ? "data-uri" : "base64-run", start: run.start, end })
      return true
    }
    /**
     * Whether the open run is data. An authoritative marker settles its kind at
     * once; an unmarked run needs structural evidence and enough ground, so its
     * characters are withheld only once they cannot be ordinary prose.
     */
    const isData = (): boolean =>
      this.run !== undefined &&
      (this.run.authoritative ||
        (isEncodedRun(this.run) && absoluteStart + limit - this.run.start >= threshold))

    // A run the previous chunk left open is decided now that it has ended.
    if (this.run !== undefined) 
    {
      while (index < limit && BASE64_CHARACTER.test(combined.charAt(index))) 
      {
        accumulateRun(combined.charAt(index))
        index++
      }
      if (index === limit) 
      {
        if (!isData()) flushProse(limit)
        return this.result(segments, regions, text, base)
      }
      const encoded = settleRun(absoluteStart + index)
      proseStart = encoded ? index : 0
    }

    while (index < limit) 
    {
      if (this.openLiteral !== undefined) 
      {
        const closeAt = combined.indexOf(this.openLiteral.close, index)
        if (closeAt < 0 || closeAt >= limit) 
        {
          this.openLiteral = { start: this.openLiteral.start, close: this.openLiteral.close }
          return this.result(segments, regions, text, base)
        }
        regions.push({
          kind: "abe-literal",
          start: absoluteStart + index,
          end: absoluteStart + closeAt + this.openLiteral.close.length
        })
        index = closeAt + this.openLiteral.close.length
        proseStart = index
        this.openLiteral = undefined
        continue
      }
      if (combined.startsWith(DATA_URI_PREFIX, index)) 
      {
        const markerAt = combined.indexOf(BASE64_MARKER, index + DATA_URI_PREFIX.length)
        const mediaEnd = Math.min(combined.length, index + DATA_URI_PREFIX.length + MAX_MEDIA_TYPE_CHARS)
        const media = combined.slice(index + DATA_URI_PREFIX.length, markerAt >= 0 ? markerAt : mediaEnd)
        if (markerAt >= 0 && markerAt < limit && !/\s/.test(media)) 
        {
          flushProse(index)
          index = markerAt + BASE64_MARKER.length
          proseStart = index
          // The body follows the marker, so the marker settles its kind.
          this.run = emptyRun(absoluteStart + index, true)
          continue
        }
        if (markerAt < 0 && !/\s/.test(combined.slice(index + DATA_URI_PREFIX.length, mediaEnd))) 
        {
          // The marker is not finished yet: hold it whole and complete it next.
          flushProse(index)
          this.held = { text: combined.slice(index), start: absoluteStart + index }
          return this.result(segments, regions, text, base)
        }
      }
      const delimiter = ABE_DELIMITERS.find(([open]) => combined.startsWith(open, index))
      if (delimiter !== undefined) 
      {
        const [open, close] = delimiter
        flushProse(index)
        const closeAt = combined.indexOf(close, index + open.length)
        if (closeAt < 0 || closeAt >= limit) 
        {
          this.openLiteral = { start: absoluteStart + index, close }
          return this.result(segments, regions, text, base)
        }
        regions.push({ kind: "abe-literal", start: absoluteStart + index, end: absoluteStart + closeAt + close.length })
        index = closeAt + close.length
        proseStart = index
        continue
      }
      if (BASE64_START.test(combined.charAt(index))) 
      {
        if (this.run === undefined) this.run = emptyRun(absoluteStart + index, false)
        let end = index
        while (end < limit && BASE64_CHARACTER.test(combined.charAt(end))) 
        {
          accumulateRun(combined.charAt(end))
          end++
        }
        if (end === limit) 
        {
          // The chunk ends inside the run: prose up to it is reported, and the
          // run is withheld only once it carries structural evidence and enough
          // ground to be data.
          flushProse(index)
          if (!isData()) flushProse(limit)
          return this.result(segments, regions, text, base)
        }
        if (settleRun(absoluteStart + end)) 
        {
          flushProse(index)
          proseStart = end
        }
        index = end
        continue
      }
      index++
    }
    if (waiting > 0) this.held = { text: combined.slice(limit), start: absoluteStart + limit }
    flushProse(limit)
    return this.result(segments, regions, text, base)
  }

  /** What this chunk kept out of the analysis: everything not reported as prose. */
  private result(segments: StreamSegment[], regions: EncodedRegion[], text: string, base: number): StreamScan
  {
    const analysed = segments.reduce((sum, segment) => 
    {
      const from = Math.max(segment.start, base)
      const to = Math.min(segment.start + segment.text.length, base + text.length)
      return sum + Math.max(0, to - from)
    }, 0)
    return { segments, regions, excludedChars: text.length - analysed }
  }
}

/** How many trailing characters could be the beginning of a marker. */
const unfinishedMarkerLength = (combined: string): number =>
{
  const longest = MARKER_PREFIXES.reduce((limit, marker) => Math.max(limit, marker.length), 0)
  for (let length = Math.min(longest, combined.length); length > 0; length--) 
  {
    const tail = combined.slice(combined.length - length)
    // A tail that is already the whole marker is complete, not unfinished.
    if (MARKER_PREFIXES.some((marker) => length < marker.length && marker.startsWith(tail))) return length
  }
  return 0
}