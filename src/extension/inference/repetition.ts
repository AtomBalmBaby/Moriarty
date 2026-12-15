/**
 * Provider-independent repetition detection for model-generated streams.
 *
 * The guard in `registry.ts` feeds it what a provider produced, channel by
 * channel: the visible text, the reasoning shown beside it, and the tool-call
 * arguments. Tool results, user input, retrieved evidence and replayed history
 * never come through here, so a model that echoes a long log back is not
 * treated as if it had generated it.
 *
 * Work is incremental: each feed looks only at the characters it was given,
 * remembering the unit it last compared. The window is bounded, so memory does
 * not grow with the reply and a long stream is never rescanned from the start.
 */

import { IncrementalEncodedContentScanner, MIN_BASE64_RUN_CHARS, type StreamSegment } from "./encoded-content"

export type RepetitionChannel = "text" | "reasoning" | "tool-arguments"

export interface RepetitionConfig {
  enabled: boolean
  /** Characters kept per channel; older content is dropped, not remembered. */
  maxWindowChars: number
  /** Shortest unit that can count as a repeated pattern. */
  minUnitChars: number
  /** Identical units in a row before text and reasoning are called pathological. */
  minRepeatedUnits: number
  /** The same, for content that looks like source code: structural runs are normal there. */
  minCodeLikeRepeatedUnits: number
  /** Identical units in a row before tool arguments are called pathological. */
  minToolArgumentRepeatedUnits: number
  /** Repeated words, as whole words; a single word needs this many occurrences. */
  minWordRepetitions: number
  /** How many words of history each word pattern may look back over. */
  maxWordWindow: number
  /** Longest unit period the detector tracks. */
  maxBlockPeriod: number
  /** Repetition must cover at least this many characters before it is reported. */
  minRepeatedChars: number
  /** Continuations the loop may retry before it stops and reports. */
  maxRecoveryAttempts: number
  fuzzyEnabled: boolean
  discourseEnabled: boolean
  compressionEnabled: boolean
  sensitivity: "low" | "medium" | "high"
  fuzzySimilarityThreshold: number
  minFuzzyOccurrences: number
  minDiscourseOccurrences: number
  recoveryInstruction: string
  automaticRecoveryEnabled: boolean
  recoveryReasoningBudgetTokens?: number
  recoveryTemperature?: number
  recoveryPresencePenalty?: number
}

export const DEFAULT_REPETITION_CONFIG: RepetitionConfig = {
  enabled: true,
  maxWindowChars: 8192,
  minUnitChars: 2,
  minRepeatedUnits: 8,
  minCodeLikeRepeatedUnits: 24,
  minToolArgumentRepeatedUnits: 10,
  minWordRepetitions: 12,
  maxWordWindow: 256,
  maxBlockPeriod: 512,
  minRepeatedChars: 40,
  maxRecoveryAttempts: 2,
  fuzzyEnabled: true,
  discourseEnabled: true,
  compressionEnabled: false,
  sensitivity: "medium",
  fuzzySimilarityThreshold: 0.75,
  minFuzzyOccurrences: 10,
  minDiscourseOccurrences: 3,
  recoveryInstruction: "Stop thinking about it and just do it already!",
  automaticRecoveryEnabled: true
}

/** Repetition settings, clamped to usable values. */
export const repetitionConfigFrom = (settings: {
  enabled?: boolean
  maxWindowChars?: number
  minRepeatedUnits?: number
  minCodeLikeRepeatedUnits?: number
  minToolArgumentRepeatedUnits?: number
  minWordRepetitions?: number
  minRepeatedChars?: number
  maxRecoveryAttempts?: number
  fuzzyEnabled?: boolean
  discourseEnabled?: boolean
  compressionEnabled?: boolean
  sensitivity?: "low" | "medium" | "high"
  fuzzySimilarityThreshold?: number
  minFuzzyOccurrences?: number
  minDiscourseOccurrences?: number
  recoveryInstruction?: string
  automaticRecoveryEnabled?: boolean
  recoveryReasoningBudgetTokens?: number
  recoveryTemperature?: number
  recoveryPresencePenalty?: number
}): RepetitionConfig =>
{
  const whole = (value: number | undefined, fallback: number, maximum: number): number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? Math.min(maximum, value)
      : fallback
  const attempts = (value: number | undefined): number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 16 ? value : DEFAULT_REPETITION_CONFIG.maxRecoveryAttempts
  const threshold = (value: number | undefined): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
      ? value
      : DEFAULT_REPETITION_CONFIG.fuzzySimilarityThreshold
  const budget = (value: number | undefined): number | undefined =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 65536 ? value : undefined
  const sampling = (value: number | undefined, minimum: number, maximum: number): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum ? value : undefined
  return {
    enabled: settings.enabled ?? DEFAULT_REPETITION_CONFIG.enabled,
    maxWindowChars: whole(settings.maxWindowChars, DEFAULT_REPETITION_CONFIG.maxWindowChars, 65536),
    minUnitChars: DEFAULT_REPETITION_CONFIG.minUnitChars,
    minRepeatedUnits: whole(settings.minRepeatedUnits, DEFAULT_REPETITION_CONFIG.minRepeatedUnits, 4096),
    minCodeLikeRepeatedUnits: whole(settings.minCodeLikeRepeatedUnits, DEFAULT_REPETITION_CONFIG.minCodeLikeRepeatedUnits, 4096),
    minToolArgumentRepeatedUnits: whole(settings.minToolArgumentRepeatedUnits, DEFAULT_REPETITION_CONFIG.minToolArgumentRepeatedUnits, 4096),
    minWordRepetitions: whole(settings.minWordRepetitions, DEFAULT_REPETITION_CONFIG.minWordRepetitions, 4096),
    maxWordWindow: DEFAULT_REPETITION_CONFIG.maxWordWindow,
    maxBlockPeriod: DEFAULT_REPETITION_CONFIG.maxBlockPeriod,
    minRepeatedChars: whole(settings.minRepeatedChars, DEFAULT_REPETITION_CONFIG.minRepeatedChars, 16384),
    maxRecoveryAttempts: attempts(settings.maxRecoveryAttempts),
    fuzzyEnabled: settings.fuzzyEnabled ?? DEFAULT_REPETITION_CONFIG.fuzzyEnabled,
    discourseEnabled: settings.discourseEnabled ?? DEFAULT_REPETITION_CONFIG.discourseEnabled,
    compressionEnabled: settings.compressionEnabled ?? false,
    sensitivity: settings.sensitivity ?? DEFAULT_REPETITION_CONFIG.sensitivity,
    fuzzySimilarityThreshold: threshold(settings.fuzzySimilarityThreshold),
    minFuzzyOccurrences: whole(settings.minFuzzyOccurrences, DEFAULT_REPETITION_CONFIG.minFuzzyOccurrences, 4096),
    minDiscourseOccurrences: whole(settings.minDiscourseOccurrences, DEFAULT_REPETITION_CONFIG.minDiscourseOccurrences, 4096),
    recoveryInstruction: typeof settings.recoveryInstruction === "string" && settings.recoveryInstruction.trim().length > 0
      ? settings.recoveryInstruction.trim().slice(0, 4000)
      : DEFAULT_REPETITION_CONFIG.recoveryInstruction,
    automaticRecoveryEnabled: settings.automaticRecoveryEnabled ?? DEFAULT_REPETITION_CONFIG.automaticRecoveryEnabled,
    recoveryReasoningBudgetTokens: budget(settings.recoveryReasoningBudgetTokens),
    recoveryTemperature: sampling(settings.recoveryTemperature, 0, 2),
    recoveryPresencePenalty: sampling(settings.recoveryPresencePenalty, -2, 2)
  }
}

export type RepetitionDiagnosticId =
  | "MORIARTY-RPT-IDENTICAL-UNIT"
  | "MORIARTY-RPT-PERIODIC-SEQUENCE"
  | "MORIARTY-RPT-REPEATED-WORD"
  | "MORIARTY-RPT-REPEATED-PHRASE"
  | "MORIARTY-RPT-REPEATED-BLOCK"
  | "MORIARTY-RPT-FUZZY-SENTENCE"
  | "MORIARTY-RPT-DISCOURSE-PIVOT"

export interface RepetitionDiagnostic
{
  id: RepetitionDiagnosticId
  message: string
}

export const repetitionDiagnostic = (detection: RepetitionDetection): RepetitionDiagnostic =>
{
  const measured = `${detection.repetitions} repetitions across ${detection.repeatedChars} characters in ${detection.channel}`
  switch (detection.pattern)
  {
    case "identical-unit":
      return { id: "MORIARTY-RPT-IDENTICAL-UNIT", message: `Identical ${detection.unitLength}-character units repeated consecutively; ${measured}.` }
    case "periodic-sequence":
      return { id: "MORIARTY-RPT-PERIODIC-SEQUENCE", message: `A short periodic sequence recurred; ${measured}.` }
    case "repeated-word":
      return { id: "MORIARTY-RPT-REPEATED-WORD", message: `A word was repeated beyond the word-repetition threshold; ${measured}.` }
    case "repeated-phrase":
      return { id: "MORIARTY-RPT-REPEATED-PHRASE", message: `A repeated phrase exceeded the configured repetition threshold; ${measured}.` }
    case "repeated-block":
      return { id: "MORIARTY-RPT-REPEATED-BLOCK", message: `A long repeated block exceeded the configured repetition threshold; ${measured}.` }
    case "fuzzy-sentence":
      return { id: "MORIARTY-RPT-FUZZY-SENTENCE", message: `Semantically similar sentences repeatedly appeared; ${measured}, confidence ${detection.confidence?.toFixed(2) ?? "unknown"}.` }
    case "discourse-pivot":
      return { id: "MORIARTY-RPT-DISCOURSE-PIVOT", message: `Discourse pivots recurred without productive progression; ${measured}.` }
  }
}


export type RepetitionPattern =
  | "identical-unit"
  | "periodic-sequence"
  | "repeated-word"
  | "repeated-phrase"
  | "repeated-block"
  | "fuzzy-sentence"
  | "discourse-pivot"

export interface RepetitionDetection {
  channel: RepetitionChannel
  pattern: RepetitionPattern
  repeatedChars: number
  unitLength: number
  repetitions: number
  /** Bounded sample of what repeated, for the diagnostic record. */
  evidence: string
  category?: "exact" | "fuzzy" | "discourse"
  severity?: "low" | "medium" | "high"
  confidence?: number
  onsetChars?: number
  spanStartChars?: number
  spanEndChars?: number
  measurements?: Record<string, number | string>
}

export interface RepetitionMetrics {
  channels: Record<RepetitionChannel, number>
  charsProcessed: number
  windowChars: number
  elapsedMs: number
  feeds: number
  /** Units compared: grows with what was fed, never with the whole reply. */
  unitsCompared: number
  /** Characters of encoded and structured payloads left out of the analysis. */
  encodedChars: number
  /** Encoded regions recognised in this stream. */
  encodedRegions: number
}

const normalize = (text: string): string =>
  text.normalize("NFKC").replace(/\r/g, "").replace(/[ \t]+/g, " ").toLowerCase()

/** Unit lengths tracked: dense up to 64, sparse above it. A block longer than 512 is not seen. */
const PERIODS = [...Array.from({ length: 64 }, (_, index) => index + 1), 80, 96, 128, 160, 192, 256, 320, 384, 448, 512]
const WORD_PERIODS = [1, 2, 3, 4, 5, 6, 8]

/** Source code repeats structure on purpose: braces, semicolons and newlines. */
const looksLikeCode = (unit: string): boolean => /[{};]|\n/.test(unit)

interface UnitState {
  pending: string
  reference: string | undefined
  run: number
}

interface WordState {
  reference: string | undefined
  run: number
}

const emptyCounts = (): Record<RepetitionChannel, number> => ({
  text: 0,
  reasoning: 0,
  "tool-arguments": 0
})

const sample = (text: string): string => text.slice(0, 160)

/** What a repetition report says about recovery so far. */
export type RepetitionRecoveryPhase = "initial" | "recovery" | "exhausted"

export interface RepetitionReport
{
  detection?: RepetitionDetection
  metrics?: RepetitionMetrics
  quarantine?: RepetitionQuarantine
  recoveryInstruction?: string
  temporaryAdjustments?: { reasoningBudgetTokens?: number; temperature?: number; presencePenalty?: number }
  /** This repetition event within the current streak, counted from 1. */
  occurrence: number
  /** Initial execution, a recovery attempt, or the exhausted bound. */
  phase: RepetitionRecoveryPhase
  /** Recovery attempts already made, counted from 1; 0 when none was made. */
  attempt: number
  maxAttempts: number
  /** True when the loop carried on; false when it stopped and reported instead. */
  recovered: boolean
  /** True when the bound was reached and no further attempt is possible. */
  exhausted: boolean
  /** What had already been dispatched before the stream turned pathological. */
  dispatchedBeforeDetection: number
  /** The call that triggered detection was incomplete, so it was never run. */
  incompleteCallSkipped: boolean
}


export class IncrementalRepetitionDetector
{
  private readonly window = new Map<RepetitionChannel, string>()
  private readonly rawWindow = new Map<RepetitionChannel, string>()
  private readonly units = new Map<RepetitionChannel, Map<number, UnitState>>()
  private readonly words = new Map<RepetitionChannel, string[]>()
  private readonly wordRuns = new Map<RepetitionChannel, Map<number, WordState>>()
  private readonly reasoningSentences: Array<{ text: string; words: string[]; start: number }> = []
  private reasoningPending = ""
  private reasoningPendingStart = 0
  private discoursePivots = 0
  private readonly counts = emptyCounts()
  private feeds = 0
  private unitsCompared = 0
  private readonly startedAt = Date.now()
  private readonly scanners = new Map<RepetitionChannel, IncrementalEncodedContentScanner>()
  /** Characters fed per channel, so an encoded region carries stream offsets. */
  private readonly streamChars = new Map<RepetitionChannel, number>()
  /** Absolute stream offset where each channel's bounded raw window begins. */
  private readonly rawWindowStart = new Map<RepetitionChannel, number>()
  private encodedChars = 0
  private encodedRegions = 0

  constructor(private readonly config: RepetitionConfig = DEFAULT_REPETITION_CONFIG)
{}

  /** Looks only at what this feed added. */
  feed(channel: RepetitionChannel, text: string): RepetitionDetection | undefined
  {
    if (!this.config.enabled || !text) return undefined
    // Tool arguments are executable payloads, not prose.
    if (channel === "tool-arguments") return undefined
    this.feeds++
    this.counts[channel] += text.length

    const base = this.streamChars.get(channel) ?? 0
    this.streamChars.set(channel, base + text.length)
    // Encoded payloads are set aside before anything is compared.
    const scan = this.scannerFor(channel).scan(text, base)
    this.encodedRegions += scan.regions.length
    this.encodedChars += scan.excludedChars

    const rawCurrent = `${this.rawWindow.get(channel) ?? ""}${text}`
    const retained = rawCurrent.length > this.config.maxWindowChars
      ? rawCurrent.slice(-this.config.maxWindowChars)
      : rawCurrent
    this.rawWindow.set(channel, retained)
    // The window is a tail of the stream, so its offsets travel with it.
    this.rawWindowStart.set(channel, base + text.length - retained.length)

    let exact: RepetitionDetection | undefined
    let analysedEnd = base
    for (let index = 0; index < scan.segments.length && !exact; index++) 
    {
      // Encoded content between two prose pieces breaks any consecutive run.
      if (index > 0) this.interrupt(channel)
      const segment = scan.segments[index]
      const normalized = normalize(segment.text)
      analysedEnd = segment.start + segment.text.length
      if (!normalized.trim()) continue
      const current = `${this.window.get(channel) ?? ""}${normalized}`
      this.window.set(channel, current.length > this.config.maxWindowChars
        ? current.slice(-this.config.maxWindowChars)
        : current)
      exact = this.checkUnits(channel, normalized) ?? this.checkWords(channel, normalized)
    }
    if (exact)
    {
      // Offsets are absolute stream positions clamped to what the bounded raw
      // window still holds, so a stream longer than the window quarantines
      // instead of collapsing its span onto the window's own length.
      const windowStart = this.rawWindowStart.get(channel) ?? base
      const spanEnd = Math.max(analysedEnd, windowStart)
      const onset = Math.max(windowStart, spanEnd - exact.repeatedChars)
      return {
        ...exact,
        category: "exact",
        severity: exact.repetitions >= this.config.minRepeatedUnits * 2 ? "high" : "medium",
        confidence: 1,
        onsetChars: onset,
        spanStartChars: onset,
        spanEndChars: spanEnd
      }
    }
    if (channel === "reasoning") return this.checkReasoning(scan.segments)
    return undefined
  }

  metrics(): RepetitionMetrics 
{
    let windowChars = 0
    for (const value of this.window.values()) windowChars += value.length
    return {
      channels: { ...this.counts },
      charsProcessed: Object.values(this.counts).reduce((sum, value) => sum + value, 0),
      windowChars,
      elapsedMs: Math.max(0, Date.now() - this.startedAt),
      feeds: this.feeds,
      unitsCompared: this.unitsCompared,
      encodedChars: this.encodedChars,
      encodedRegions: this.encodedRegions
    }
  }

  seenRaw(channel: RepetitionChannel): string
  {
    return this.rawWindow.get(channel) ?? ""
  }
  /** Where the retained raw window begins in the channel stream. */
  rawWindowOffset(channel: RepetitionChannel): number
  {
    return this.rawWindowStart.get(channel) ?? 0
  }
  /** Characters this channel has been fed in total, beyond the bounded window. */
  fedChars(channel: RepetitionChannel): number
  {
    return this.counts[channel]
  }
  /** What the reply looked like so far, bounded to the window: for the record. */
  seen(channel: RepetitionChannel): string 
{
    return this.window.get(channel) ?? ""
  }
  /**
   * Splits reasoning incrementally, compares bounded recent normalized units,
   * and preserves the likely first repeated unit as the quarantine onset.
   */
  private checkReasoning(segments: StreamSegment[]): RepetitionDetection | undefined
{
    if (!this.config.fuzzyEnabled) return undefined
    for (const segment of segments) this.ingestReasoning(segment.text, segment.start)
    if (this.reasoningSentences.length > 32) this.reasoningSentences.splice(0, this.reasoningSentences.length - 32)

    const threshold = this.config.fuzzySimilarityThreshold ?? 0.75
    const configuredMinimum = this.config.minFuzzyOccurrences ?? 10
    const minimum = Math.max(2, configuredMinimum)
    let bestSimilarity = 0
    let firstMatch = -1
    let matching = 0
    let consecutiveMatching = 0
    let longestConsecutiveMatching = 0
    for (let index = 1; index < this.reasoningSentences.length; index++)
    {
      const current = this.reasoningSentences[index]
      let closest = 0
      for (let earlier = 0; earlier < index; earlier++)
      {
        const similarity = this.sentenceSimilarity(this.reasoningSentences[earlier], current)
        closest = Math.max(closest, similarity)
      }
      if (closest >= threshold)
      {
        matching++
        consecutiveMatching++
        longestConsecutiveMatching = Math.max(longestConsecutiveMatching, consecutiveMatching)
        bestSimilarity = Math.max(bestSimilarity, closest)
        if (firstMatch < 0) firstMatch = index
      }
      else
      {
        consecutiveMatching = 0
      }
    }
    const unitLength = this.reasoningSentences[firstMatch]?.text.length ?? 0
    const windowStart = this.rawWindowStart.get("reasoning") ?? 0
    const streamEnd = this.streamChars.get("reasoning") ?? 0
    const spanEnd = Math.max(streamEnd, windowStart)
    const onset = Math.max(windowStart, this.reasoningSentences[firstMatch]?.start ?? windowStart)
    const repeatedChars = Math.max(0, spanEnd - onset)
    const density = this.reasoningSentences.length > 0 ? (matching + 1) / this.reasoningSentences.length : 0
    const sustained = longestConsecutiveMatching + 1 >= Math.min(4, minimum)
    const substantial = unitLength >= 32 && repeatedChars >= this.config.minRepeatedChars
    if (matching + 1 >= minimum && substantial && density >= 0.6 && sustained)
    {
      return {
        channel: "reasoning",
        category: "fuzzy",
        pattern: "fuzzy-sentence",
        repeatedChars,
        unitLength,
        repetitions: matching + 1,
        evidence: sample(this.reasoningSentences[firstMatch]?.text ?? ""),
        severity: matching + 1 >= minimum + 2 ? "high" : "medium",
        confidence: Math.min(1, bestSimilarity),
        onsetChars: onset,
        spanStartChars: onset,
        spanEndChars: spanEnd,
        measurements: { similarity: bestSimilarity, recentUnits: this.reasoningSentences.length, density, consecutiveMatches: longestConsecutiveMatching + 1 }
      }
    }
    if (this.config.discourseEnabled !== false && this.discoursePivots >= (this.config.minDiscourseOccurrences ?? 3) && matching >= 2)
    {
      const onset = Math.max(windowStart, this.reasoningSentences[0]?.start ?? windowStart)
      return {
        channel: "reasoning",
        category: "discourse",
        pattern: "discourse-pivot",
        repeatedChars: this.reasoningSentences.reduce((sum, unit) => sum + unit.text.length, 0),
        unitLength: 0,
        repetitions: this.discoursePivots,
        evidence: "Repeated discourse pivots with no productive progression",
        severity: "medium",
        confidence: Math.min(1, 0.5 + matching * 0.15),
        onsetChars: onset,
        spanStartChars: onset,
        spanEndChars: spanEnd,
        measurements: { pivots: this.discoursePivots, similarUnits: matching }
      }
    }
    return undefined
  }

  /** Adds one linguistic piece, keeping its offsets in the raw stream. */
  private ingestReasoning(text: string, start: number): void
  {
    const combined = this.reasoningPending + text
    const combinedStart = this.reasoningPending.length ? this.reasoningPendingStart : start
    const parts = combined.split(/(?:\r?\n+|[.!?](?:["')\]}]+)?(?:\s+|$))/)
    if (parts.length > 1)
    {
      const remainder = parts.pop() ?? ""
      let searchFrom = 0
      for (const raw of parts)
      {
        const foundAt = combined.indexOf(raw, searchFrom)
        if (foundAt >= 0) searchFrom = foundAt + raw.length
        const unit = raw.trim()
        if (!unit) continue
        // The pending tail came from an earlier feed; the rest is this one.
        const offset = foundAt < this.reasoningPending.length
          ? this.reasoningPendingStart + foundAt
          : start + foundAt - this.reasoningPending.length
        this.addReasoningSentence(unit, Math.max(0, offset))
      }
      this.reasoningPending = remainder
      this.reasoningPendingStart = combinedStart + combined.length - remainder.length
    }
    else
    {
      this.reasoningPending = combined
      this.reasoningPendingStart = combinedStart
      if (this.reasoningPending.length >= 160 && /\s/.test(text) && !/[.!?]\s*$/.test(text))
      {
        this.addReasoningSentence(this.reasoningPending.trim(), this.reasoningPendingStart)
        this.reasoningPending = ""
        this.reasoningPendingStart = 0
      }
    }
  }

  private addReasoningSentence(raw: string, start = 0): void
  {
    const text = raw.replace(/\s+/g, " ").trim()
    if (text.length < 12) return
    // Source/code expressions are executable structure, not natural-language deliberation.
    if (/^[\s]*(?:if\b|for\b|while\b|def\b|class\b|import\b|from\b|return\b|const\b|let\b|var\b)/i.test(text)
      || /(?:=>|==|!=|<=|>=|&&|\|\||\b(?:isinstance|typeof|instanceof)\s*\()/.test(text)
      || /[{};()[\]<>]/.test(text)) return
    // A numeric run or short line counter is handled by exact-periodicity detection.
    if (/\b(?:line|item|step)\s*\d+\b/i.test(text)) return
    const normalized = text.toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, "")
      .replace(/\s+/g, " ")
      .trim()
    if (!normalized) return
    const stopWords = new Set(["a", "an", "the", "i", "ill", "me", "let", "to", "of", "for", "by", "with", "and", "or", "is", "it", "that", "this", "my", "we", "should", "will", "already", "before", "then", "now", "start", "set", "up", "checking", "check", "verify", "verifying", "committing", "documentation", "changes", "modifications"])
    const words = normalized.split(" ").filter((word) => word.length > 1 && !stopWords.has(word))
    if (words.length < 3) return
    this.reasoningSentences.push({ text, words, start })
    if (/\b(?:actually|wait|hold on|let me reconsider|alternatively|i['’]ll start by|let me check|i need to verify)\b/i.test(normalized)) this.discoursePivots++
  }

  private sentenceSimilarity(left: { words: string[] }, right: { words: string[] }): number
  {
    const leftSet = new Set(left.words)
    const rightSet = new Set(right.words)
    if (!leftSet.size || !rightSet.size) return 0
    let intersection = 0
    for (const word of leftSet) if (rightSet.has(word)) intersection++
    const union = leftSet.size + rightSet.size - intersection
    const jaccard = intersection / union
    const leftCounts = new Map<string, number>()
    const rightCounts = new Map<string, number>()
    for (const word of left.words) leftCounts.set(word, (leftCounts.get(word) ?? 0) + 1)
    for (const word of right.words) rightCounts.set(word, (rightCounts.get(word) ?? 0) + 1)
    let multisetIntersection = 0
    for (const [word, count] of leftCounts) multisetIntersection += Math.min(count, rightCounts.get(word) ?? 0)
    const multiset = (2 * multisetIntersection) / (left.words.length + right.words.length)
    return Math.max(jaccard, multiset)
  }
  /** Forgets unfinished units where an encoded payload interrupted the prose. */
  private interrupt(channel: RepetitionChannel): void 
{
    for (const state of this.units.get(channel)?.values() ?? []) 
{
      state.pending = ""
      state.run = 0
    }
  }

  private scannerFor(channel: RepetitionChannel): IncrementalEncodedContentScanner 
{
    let scanner = this.scanners.get(channel)
    if (!scanner) 
    {
      // A run stops being prose once it is at least as long as the shortest
      // repetition this detector could report, and never shorter than 48.
      scanner = new IncrementalEncodedContentScanner(
        Math.max(MIN_BASE64_RUN_CHARS, Math.max(1, this.config.minRepeatedChars))
      )
      this.scanners.set(channel, scanner)
    }
    return scanner
  }

  private checkUnits(channel: RepetitionChannel, appended: string): RepetitionDetection | undefined 
{
    const states = this.units.get(channel) ?? new Map<number, UnitState>()
    this.units.set(channel, states)
    this.units.set(channel, states)

    for (const period of PERIODS) 
{
      if (period < this.config.minUnitChars || period > this.config.maxBlockPeriod) continue
      const state = states.get(period) ?? { pending: "", reference: undefined, run: 0 }
      states.set(period, state)

      for (const character of appended) 
{
        state.pending += character
        if (state.pending.length < period) continue
        this.unitsCompared++
        const unit = state.pending
        state.pending = ""
        if (state.reference === undefined) 
{
          state.reference = unit
          state.run = 1
          continue
        }
        state.run = unit === state.reference ? state.run + 1 : 1
        if (state.run === 1) 
{
          state.reference = unit
          continue
        }
        const needed = channel === "tool-arguments"
          ? this.config.minToolArgumentRepeatedUnits
          : looksLikeCode(unit)
            ? this.config.minCodeLikeRepeatedUnits
            : this.config.minRepeatedUnits
        if (state.run < needed || period * state.run < this.config.minRepeatedChars) continue
        return {
          channel,
          pattern: period <= 4 ? "identical-unit" : period <= 16 ? "periodic-sequence" : period >= 64 ? "repeated-block" : "repeated-phrase",
          repeatedChars: period * state.run,
          unitLength: period,
          repetitions: state.run,
          evidence: sample(unit)
        }
      }
    }
    return undefined
  }

  private checkWords(channel: RepetitionChannel, appended: string): RepetitionDetection | undefined 
{
    const appendedWords = appended.split(" ").filter(Boolean)
    if (!appendedWords.length) return undefined

    const history = this.words.get(channel) ?? []
    this.words.set(channel, history)
    const runs = this.wordRuns.get(channel) ?? new Map<number, WordState>()
    this.wordRuns.set(channel, runs)

    for (const word of appendedWords) 
{
      history.push(word)
      if (history.length > this.config.maxWordWindow) history.shift()
      for (const period of WORD_PERIODS) 
{
        const state = runs.get(period) ?? { reference: undefined, run: 0 }
        runs.set(period, state)
        if (history.length < period * 2) continue
        this.unitsCompared++
        const unit = history.slice(-period).join(" ")
        if (state.reference === undefined) 
{
          state.reference = unit
          state.run = 1
          continue
        }
        const same = unit === state.reference
        state.run = same ? state.run + 1 : 1
        if (!same) 
{
          state.reference = unit
          continue
        }
        const needed = period === 1 ? this.config.minWordRepetitions : this.config.minRepeatedUnits
        if (looksLikeCode(unit) && channel !== "tool-arguments") continue
        // A single repeated word needs only its own occurrences; a phrase must cover ground.
        if (state.run < needed) continue
        if (period > 1 && unit.length * state.run < this.config.minRepeatedChars) continue
        return {
          channel,
          pattern: period === 1 ? "repeated-word" : "periodic-sequence",
          repeatedChars: unit.length * state.run,
          unitLength: unit.length,
          repetitions: state.run,
          evidence: sample(unit)
        }
      }
    }
    return undefined
  }
}

export interface RepetitionQuarantine
{
  /** Characters this channel produced in total, beyond the bounded window. */
  originalChars: number
  estimatedTokens: number
  /** Where the retained raw window begins in the channel stream. */
  windowStartChars?: number
  quarantineStartChars: number
  quarantineEndChars: number
  validPrefix: string
  quarantinedReasoning: string
}

export class RepetitionDetected extends Error
{
  constructor(
    public readonly detection: RepetitionDetection,
    public readonly metrics: RepetitionMetrics,
    public readonly quarantine?: RepetitionQuarantine
  )
{
    const diagnostic = repetitionDiagnostic(detection)
    super(`[${diagnostic.id}] Agent harness repetition detected: ${diagnostic.message} Evidence: ${JSON.stringify(detection.evidence)}`)
    this.name = "RepetitionDetected"
  }
}
/**
 * How the recovery accounting reads. `attempt` counts recovery attempts already
 * made, so it never passes the bound: an exhausted report says the bound was
 * reached, instead of naming an attempt number above the maximum.
 */
export const describeRecovery = (report: RepetitionReport): string =>
{
  if (report.exhausted) 
    return report.maxAttempts > 0
      ? `recovery exhausted after ${report.maxAttempts} of ${report.maxAttempts} attempts`
      : "recovery exhausted; no recovery attempts are configured"
  if (report.phase === "initial") return "the first repetition of this reply, before any recovery attempt"
  return `recovery attempt ${report.attempt} of ${report.maxAttempts}`
}

export class RepetitionRecoverySuspended extends Error
{
  constructor(public readonly operationId?: string, public readonly report?: RepetitionReport)
  {
    const diagnostic = report?.detection ? repetitionDiagnostic(report.detection) : undefined
    const detection = diagnostic ? ` ${diagnostic.id}: ${diagnostic.message}` : ""
    const recovery = report ? ` ${describeRecovery(report)}.` : ""
    super(`[MORIARTY-RPT-RECOVERY-EXHAUSTED] Agent harness operation suspended.${detection}${recovery}`)
    this.name = "RepetitionRecoverySuspended"
  }
  readonly reason = "repetition-recovery-exhausted"
  readonly source = "agent-harness"
}
