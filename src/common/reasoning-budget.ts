/**
 * Explicit reasoning token budgets, and the answer allowance beside them.
 *
 * Some servers let a request say how many tokens the model may spend thinking,
 * as a count rather than an effort word. That count and the answer are two
 * separate allocations: thinking is budgeted on its own, and the answer gets
 * its own allowance. Nothing here talks to a server or reads a setting; it is
 * the ladder, the arithmetic, and the reading of a setting, so the webview, the
 * extension and the tests all agree on the same figures.
 */

/** The rungs of the reasoning dropdown, lowest first. */
export const REASONING_BUDGET_LEVELS = ["low", "medium", "high", "ultra", "maximum"] as const

export type ReasoningBudgetLevel = (typeof REASONING_BUDGET_LEVELS)[number]

/** What each rung lets the model think for, in tokens. */
export const REASONING_BUDGET_TOKENS: Record<ReasoningBudgetLevel, number> = {
  low: 2048,
  medium: 4096,
  high: 6144,
  ultra: 8192,
  maximum: 65536
}

/** What each rung is called in the dropdown. */
export const REASONING_BUDGET_LABELS: Record<ReasoningBudgetLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  ultra: "Ultra",
  maximum: "Maximum"
}

/** The dropdown's rungs, in order: the value stored, what it is called, and the tokens it allows. */
export const REASONING_BUDGET_OPTIONS: ReadonlyArray<{ level: ReasoningBudgetLevel; label: string; tokens: number }> =
  REASONING_BUDGET_LEVELS.map((level) => ({
    level,
    label: REASONING_BUDGET_LABELS[level],
    tokens: REASONING_BUDGET_TOKENS[level]
  }))

/** A whole token count above zero, and nothing else. Junk is `undefined`, never a guess. */
export const positiveTokens = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

/**
 * A budget as the dropdown stores it: one of the rungs' counts and nothing
 * else, so what is saved is always a figure the dropdown can show. A count that
 * is not on the ladder is not kept; the provider stays on Auto.
 */
export const normalizeReasoningBudget = (value: unknown): number | undefined => 
{
  const tokens = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value
  const budget = positiveTokens(tokens)
  return budget === undefined
    ? undefined
    : REASONING_BUDGET_LEVELS.find((level) => REASONING_BUDGET_TOKENS[level] === budget)
      ? budget
      : undefined
}

/** The rung a count belongs to, when it is one of the ladder's. */
export const reasoningBudgetLevelOf = (tokens: number | undefined): ReasoningBudgetLevel | undefined => 
{
  if (tokens === undefined) return undefined
  return REASONING_BUDGET_LEVELS.find((level) => REASONING_BUDGET_TOKENS[level] === tokens)
}

/** The tokens a rung allows. */
export const reasoningBudgetTokensOf = (level: ReasoningBudgetLevel | undefined): number | undefined =>
  level === undefined ? undefined : REASONING_BUDGET_TOKENS[level]

/** The setting's answer allowance: `"auto"`, or a whole token count where `0` is the server's own limit. */
export type OutputAllowanceSetting = "auto" | number

/** The Auto value of that setting. */
export const OUTPUT_ALLOWANCE_AUTO = "auto"

/** What Auto answers with when there is no reasoning budget to match. */
export const DEFAULT_OUTPUT_ALLOWANCE_TOKENS = 6144

/**
 * Read the answer-allowance setting. `"auto"`, blank, or anything not a whole
 * token count is Auto, so a mistyped figure never silently asks for nothing.
 */
export const parseOutputAllowance = (value: unknown): OutputAllowanceSetting => 
{
  if (typeof value === "string") 
  {
    const text = value.trim().toLowerCase()
    if (text === "" || text === OUTPUT_ALLOWANCE_AUTO) return OUTPUT_ALLOWANCE_AUTO
    return /^\d+$/.test(text) ? Number(text) : OUTPUT_ALLOWANCE_AUTO
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : OUTPUT_ALLOWANCE_AUTO
}

/**
 * The tokens asked of the server for the answer alone. Auto matches the
 * reasoning budget, so the answer is never starved by the thinking beside it;
 * with no budget to match it is the default. `0` means the server's own limit
 * and is passed through, because that is what it asks for.
 */
export const resolveOutputAllowance = (setting: OutputAllowanceSetting, reasoningBudget: number | undefined): number => 
{
  if (setting === OUTPUT_ALLOWANCE_AUTO) return reasoningBudget ?? DEFAULT_OUTPUT_ALLOWANCE_TOKENS
  return Math.max(0, Math.floor(setting))
}

/**
 * The one figure a server that counts thinking and the answer together is
 * asked for, or `undefined` when no figure is asked for: an allowance of `0`,
 * where the server's own limit is the server's to define, or no allowance at
 * all. With no budget the figure is the allowance itself.
 */
export const combinedGenerationTokens = (
  reasoningBudget: number | undefined,
  allowance: number | undefined
): number | undefined => 
{
  const thinking = positiveTokens(reasoningBudget)
  const answer = allowance === undefined ? undefined : Math.max(0, Math.floor(allowance))
  if (answer === undefined) return undefined
  if (thinking === undefined) return answer > 0 ? answer : undefined
  // The server's own answer limit is not ours to add to a budget we do not know.
  return answer > 0 ? thinking + answer : undefined
}