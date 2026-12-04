/**
 * Stage 8 (§4.6): the projector settings, read through the host's configuration reader so the mapping from a
 * setting to a projection decision is testable without VS Code - the same shape as `readFileSettings`.
 *
 * Registering these keys in `package.json` and showing them in the inline chat settings is Stage 9's work; this
 * file only reads what the host hands it.
 *
 * An absent value takes the documented default. A value that is present but wrong is reported as an actionable
 * problem and is not quietly replaced: a projector that prunes on a threshold nobody asked for would be acting
 * on an assumption (Rule 4), so `project()` refuses to prune when this reader reports a problem.
 */
import type { ProjectorSettings } from "./projector"

/** Design §8's range for the utilization setting, as the inline control will show it. */
export const THRESHOLD_RANGE = { min: 40, max: 95, step: 5, default: 80 }

/** The hysteresis stop, in percentage points below the threshold, so pruning is not needed every step. */
export const DEFAULT_HYSTERESIS_POINTS = 5
export const HYSTERESIS_RANGE = { min: 0, max: 20 }

/** `two-tier` is the default; `stale-first` is the alternative the design allows but does not recommend. */
export const PRUNE_STRATEGIES = ["two-tier", "stale-first"] as const

export const PROJECTOR_SETTING_KEYS = {
  enabled: "chatContextPruningEnabled",
  thresholdPercent: "chatContextThresholdPercent",
  strategy: "chatContextPruneStrategy",
  hysteresisPoints: "chatContextHysteresisPoints"
}

export interface ProjectorSettingsRead {
  settings: ProjectorSettings
  /** What this reader found wrong, as the caller must be told. Nothing here substitutes a default for it. */
  problems: string[]
}

/** Every value as written, checked against what §4.6 says a setting may be. */
export const validateProjectorSettings = (settings: ProjectorSettings): string[] => {
  const problems: string[] = []
  if (typeof settings.enabled !== "boolean") return [`twinny.${PROJECTOR_SETTING_KEYS.enabled} must be true or false`]
  if (!Number.isInteger(settings.thresholdPercent)) {
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.thresholdPercent} must be a whole number between ${THRESHOLD_RANGE.min} and ${THRESHOLD_RANGE.max}`)
  } else if (settings.thresholdPercent < THRESHOLD_RANGE.min || settings.thresholdPercent > THRESHOLD_RANGE.max) {
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.thresholdPercent} is ${settings.thresholdPercent}, outside the ${THRESHOLD_RANGE.min}-${THRESHOLD_RANGE.max} range, so no threshold is planned`)
  } else if (settings.thresholdPercent % THRESHOLD_RANGE.step !== 0) {
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.thresholdPercent} is ${settings.thresholdPercent}, which the control sets only in steps of ${THRESHOLD_RANGE.step}, so this value is not one the setting can give`)
  }
  if (!Number.isInteger(settings.hysteresisPoints)) {
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.hysteresisPoints} must be a whole number between ${HYSTERESIS_RANGE.min} and ${HYSTERESIS_RANGE.max}`)
  } else if (settings.hysteresisPoints < HYSTERESIS_RANGE.min || settings.hysteresisPoints > HYSTERESIS_RANGE.max) {
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.hysteresisPoints} is ${settings.hysteresisPoints}, outside the ${HYSTERESIS_RANGE.min}-${HYSTERESIS_RANGE.max} range`)
  }
  if (!PRUNE_STRATEGIES.includes(settings.strategy)) {
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.strategy} is "${settings.strategy}", which is not one of ${PRUNE_STRATEGIES.join(" or ")}`)
  }
  return problems
}

/** The settings as the host's reader gives them, with whatever this reader could not accept. */
export const readProjectorSettings = (get: <T>(key: string, fallback: T) => T): ProjectorSettingsRead => {
  const settings: ProjectorSettings = {
    enabled: get<boolean>(PROJECTOR_SETTING_KEYS.enabled, true),
    thresholdPercent: get<number>(PROJECTOR_SETTING_KEYS.thresholdPercent, THRESHOLD_RANGE.default),
    strategy: get<ProjectorSettings["strategy"]>(PROJECTOR_SETTING_KEYS.strategy, "two-tier"),
    hysteresisPoints: get<number>(PROJECTOR_SETTING_KEYS.hysteresisPoints, DEFAULT_HYSTERESIS_POINTS)
  }
  return { settings, problems: validateProjectorSettings(settings) }
}
