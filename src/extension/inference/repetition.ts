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
  maxRecoveryAttempts: 2
}

/** The `twinny.repetition*` settings, clamped to usable values. */
export const repetitionConfigFrom = (settings: {
  enabled?: boolean
  maxWindowChars?: number
  minRepeatedUnits?: number
  minCodeLikeRepeatedUnits?: number
  minToolArgumentRepeatedUnits?: number
  minWordRepetitions?: number
  minRepeatedChars?: number
  maxRecoveryAttempts?: number
}): RepetitionConfig => 
{
  const whole = (value: number | undefined, fallback: number, maximum: number): number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? Math.min(maximum, value)
      : fallback
  /** Zero is a real answer here: no recovery attempts at all. */
  const attempts = (value: number | undefined): number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 16 ? value : DEFAULT_REPETITION_CONFIG.maxRecoveryAttempts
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
    maxRecoveryAttempts: attempts(settings.maxRecoveryAttempts)
  }
}

export type RepetitionPattern =
  | "identical-unit"
  | "periodic-sequence"
  | "repeated-word"
  | "repeated-phrase"
  | "repeated-block"

export interface RepetitionDetection {
  channel: RepetitionChannel
  pattern: RepetitionPattern
  repeatedChars: number
  unitLength: number
  repetitions: number
  /** A bounded sample of what repeated, for the diagnostic record. */
  evidence: string
}

export interface RepetitionMetrics {
  channels: Record<RepetitionChannel, number>
  charsProcessed: number
  windowChars: number
  elapsedMs: number
  feeds: number
  /** Units compared: grows with what was fed, never with the whole reply. */
  unitsCompared: number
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

export interface RepetitionReport {
  detection?: RepetitionDetection
  metrics?: RepetitionMetrics
  /** Which recovery attempt this was, counted from 1. */
  attempt: number
  maxAttempts: number
  /** True when the loop carried on; false when it stopped and reported instead. */
  recovered: boolean
  /** What had already been dispatched before the stream turned pathological. */
  dispatchedBeforeDetection: number
  /** The call that triggered detection was incomplete, so it was never run. */
  incompleteCallSkipped: boolean
}


export class IncrementalRepetitionDetector 
{
  private readonly window = new Map<RepetitionChannel, string>()
  private readonly units = new Map<RepetitionChannel, Map<number, UnitState>>()
  private readonly words = new Map<RepetitionChannel, string[]>()
  private readonly wordRuns = new Map<RepetitionChannel, Map<number, WordState>>()
  private readonly counts = emptyCounts()
  private feeds = 0
  private unitsCompared = 0
  private readonly startedAt = Date.now()

  constructor(private readonly config: RepetitionConfig = DEFAULT_REPETITION_CONFIG) 
{}

  /** Looks only at what this feed added. */
  feed(channel: RepetitionChannel, text: string): RepetitionDetection | undefined 
{
    if (!this.config.enabled || !text) return undefined
    // Tool arguments are executable payloads, not prose. Their legitimate
    // repeated syntax (for example SQL placeholders) must not abort generation.
    if (channel === "tool-arguments") return undefined
    this.feeds++
    this.counts[channel] += text.length

    const normalized = normalize(text)
    const current = `${this.window.get(channel) ?? ""}${normalized}`
    this.window.set(channel, current.length > this.config.maxWindowChars
      ? current.slice(-this.config.maxWindowChars)
      : current)

    const found =
      this.checkUnits(channel, normalized) ??
      this.checkWords(channel, normalized)
    return found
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
      unitsCompared: this.unitsCompared
    }
  }

  /** What the reply looked like so far, bounded to the window: for the record. */
  seen(channel: RepetitionChannel): string 
{
    return this.window.get(channel) ?? ""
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

export class RepetitionDetected extends Error 
{
  constructor(
    public readonly detection: RepetitionDetection,
    public readonly metrics: RepetitionMetrics
  ) 
{
    super(`Repetition detected: ${detection.pattern} (${detection.repetitions} repetitions of a ${detection.unitLength}-character unit) in ${detection.channel}: ${JSON.stringify(detection.evidence)}`)
    this.name = "RepetitionDetected"
  }
}
