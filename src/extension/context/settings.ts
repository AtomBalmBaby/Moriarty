/**
 * Stage 9 (§4.6): the projector settings, read through the host's configuration reader so the mapping from a
 * setting to a projection decision is testable without VS Code - the same shape as `readFileSettings`.
 *
 * The keys are registered in `package.json` and shown in the inline chat settings; this
 * file only reads what the host hands it.
 *
 * An absent value takes the documented default. A value that is present but wrong is reported as an actionable
 * problem and is not quietly replaced: a projector that prunes on a threshold nobody asked for would be acting
 * on an assumption (Rule 4), so `project()` refuses to prune when this reader reports a problem.
 */
import type { ProjectorSettings } from "./projector"
import { AGGRESSIVE_DEFAULT_TARGET_PERCENT, resolveCompactionStrategy } from "./strategies"

/** Design §8's range for the utilization setting, as the inline control will show it. */
export const THRESHOLD_RANGE = { min: 40, max: 95, step: 5, default: 80 }

/** The hysteresis stop, in percentage points below the threshold, so pruning is not needed every step. */
export const DEFAULT_HYSTERESIS_POINTS = 5
export const HYSTERESIS_RANGE = { min: 0, max: 20 }

/** The smallest gap the target must keep below the trigger to be a meaningful reclaim, in percentage points. */
export const MIN_TARGET_GAP_POINTS = 10

/** The post-compaction target utilization range, as the strategy selector's control will show it. */
export const TARGET_RANGE = { min: 10, max: 75, step: 5, default: AGGRESSIVE_DEFAULT_TARGET_PERCENT }

/** The selectable strategies; `two-tier` is the default control group and stays the default. */
export const PRUNE_STRATEGIES = ["two-tier", "stale-first", "aggressive"] as const

export const PROJECTOR_SETTING_KEYS = {
  enabled: "chatContextAutoPruning",
  thresholdPercent: "chatContextMaxUtilization",
  strategy: "chatContextPruneStrategy",
  hysteresisPoints: "chatContextHysteresisPoints",
  targetPercent: "chatContextCompactionTarget"
}

export interface ProjectorSettingsRead {
  settings: ProjectorSettings
  /** What this reader found wrong, as the caller must be told. Nothing here substitutes a default for it. */
  problems: string[]
}

/** Every value as written, checked against what §4.6 says a setting may be. */
export const validateProjectorSettings = (settings: ProjectorSettings): string[] => 
{
  const problems: string[] = []
  if (typeof settings.enabled !== "boolean") return [`twinny.${PROJECTOR_SETTING_KEYS.enabled} must be true or false`]
  if (!Number.isInteger(settings.thresholdPercent)) 
{
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.thresholdPercent} must be a whole number between ${THRESHOLD_RANGE.min} and ${THRESHOLD_RANGE.max}`)
  }
 else if (settings.thresholdPercent < THRESHOLD_RANGE.min || settings.thresholdPercent > THRESHOLD_RANGE.max) 
{
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.thresholdPercent} is ${settings.thresholdPercent}, outside the ${THRESHOLD_RANGE.min}-${THRESHOLD_RANGE.max} range, so no threshold is planned`)
  }
 else if (settings.thresholdPercent % THRESHOLD_RANGE.step !== 0) 
{
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.thresholdPercent} is ${settings.thresholdPercent}, which the control sets only in steps of ${THRESHOLD_RANGE.step}, so this value is not one the setting can give`)
  }
  if (!Number.isInteger(settings.hysteresisPoints)) 
{
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.hysteresisPoints} must be a whole number between ${HYSTERESIS_RANGE.min} and ${HYSTERESIS_RANGE.max}`)
  }
 else if (settings.hysteresisPoints < HYSTERESIS_RANGE.min || settings.hysteresisPoints > HYSTERESIS_RANGE.max) 
{
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.hysteresisPoints} is ${settings.hysteresisPoints}, outside the ${HYSTERESIS_RANGE.min}-${HYSTERESIS_RANGE.max} range`)
  }
  const strategy = resolveCompactionStrategy(settings.strategy)
  if (strategy === undefined) {
    problems.push(`twinny.${PROJECTOR_SETTING_KEYS.strategy} is "${settings.strategy}", which is not one of ${PRUNE_STRATEGIES.join(" or ")}`)
  }
  // The target is only read by strategies that use it; an irrelevant parameter must not block another strategy.
  if (strategy?.usesTargetPercent) {
    const target = settings.targetPercent ?? TARGET_RANGE.default
    if (!Number.isInteger(target)) {
      problems.push(`twinny.${PROJECTOR_SETTING_KEYS.targetPercent} must be a whole number between ${TARGET_RANGE.min} and ${TARGET_RANGE.max}`)
    }
    else if (target < TARGET_RANGE.min || target > TARGET_RANGE.max) {
      problems.push(`twinny.${PROJECTOR_SETTING_KEYS.targetPercent} is ${target}, outside the ${TARGET_RANGE.min}-${TARGET_RANGE.max} range, so no target is planned`)
    }
    else if (target % TARGET_RANGE.step !== 0) {
      problems.push(`twinny.${PROJECTOR_SETTING_KEYS.targetPercent} is ${target}, which the control sets only in steps of ${TARGET_RANGE.step}, so this value is not one the setting can give`)
    }
    else if (settings.thresholdPercent >= TARGET_RANGE.min && target > settings.thresholdPercent - MIN_TARGET_GAP_POINTS) {
      problems.push(`twinny.${PROJECTOR_SETTING_KEYS.targetPercent} is ${target}, which is not meaningfully below the ${settings.thresholdPercent}% trigger (at least ${MIN_TARGET_GAP_POINTS} points below); the compaction would reclaim almost nothing`)
    }
  }
  return problems
}

/** The settings as the host's reader gives them, with whatever this reader could not accept. */
export const readProjectorSettings = (get: <T>(key: string, fallback: T) => T): ProjectorSettingsRead => 
{
  const settings: ProjectorSettings = {
    enabled: get<boolean>(PROJECTOR_SETTING_KEYS.enabled, true),
    thresholdPercent: get<number>(PROJECTOR_SETTING_KEYS.thresholdPercent, THRESHOLD_RANGE.default),
    strategy: get<ProjectorSettings["strategy"]>(PROJECTOR_SETTING_KEYS.strategy, "two-tier"),
    hysteresisPoints: get<number>(PROJECTOR_SETTING_KEYS.hysteresisPoints, DEFAULT_HYSTERESIS_POINTS),
    targetPercent: get<number>(PROJECTOR_SETTING_KEYS.targetPercent, TARGET_RANGE.default)
  }
  return { settings, problems: validateProjectorSettings(settings) }
}
