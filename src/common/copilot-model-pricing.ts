export interface CopilotPricingBilling {
  unit?: "ai_credits" | "nano_aiu"
  batchSize?: number
  raw: {
    inputPrice?: number
    outputPrice?: number
    cacheReadPrice?: number
    cacheWritePrice?: number
  }
  perMillion?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }
  longContext?: unknown
  multiplier?: number
  discountPercent?: number
  refreshedAt?: number
}

export interface CopilotModelDescriptor {
  id: string
  name?: string
  contextWindow?: number
  promptContextWindow?: number
  totalContextWindow?: number
  capabilities?: string[]
  billing?: CopilotPricingBilling
}

export interface CopilotKnownCost {
  unit: "ai_credits" | "nano_aiu"
  input: number
  output: number
  cacheRead?: number
}

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

/**
 * Comparison rule for Copilot:
 * - input per million and output per million must both be reported in the same
 *   provider unit;
 * - known units are ordered before unknown/incomparable units;
 * - known prices compare input, then output, then cached-read price;
 * - a missing cached-read price is not treated as zero and is ordered after
 *   a reported cached-read price only when input and output are otherwise equal.
 */
export const copilotKnownCost = (billing: CopilotPricingBilling | undefined): CopilotKnownCost | undefined => 
{
  if (!billing?.unit) return undefined
  const input = finite(billing.perMillion?.input)
  const output = finite(billing.perMillion?.output)
  if (input === undefined || output === undefined) return undefined
  const cacheRead = finite(billing.perMillion?.cacheRead)
  return {
    unit: billing.unit,
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {})
  }
}

const costUnitLabel = (unit: "ai_credits" | "nano_aiu"): string =>
  unit === "nano_aiu" ? "nano AIU" : "AI credits"

export const copilotCompactCost = (billing: CopilotPricingBilling | undefined): string | undefined => 
{
  const cost = copilotKnownCost(billing)
  if (!cost) return undefined
  const cache = cost.cacheRead !== undefined ? ` · cache ${cost.cacheRead}` : ""
  return `${cost.input}/${cost.output}${cache} per million ${costUnitLabel(cost.unit)}`
}

export const copilotPricingTooltip = (
  billing: CopilotPricingBilling | undefined,
  context?: { total?: number; prompt?: number; output?: number }
): string => 
{
  const lines: string[] = []
  if (billing?.unit) lines.push(`Billing unit: ${costUnitLabel(billing.unit)}`)
  if (billing?.batchSize !== undefined) lines.push(`Provider batch size: ${billing.batchSize}`)
  const input = finite(billing?.perMillion?.input)
  const output = finite(billing?.perMillion?.output)
  const cacheRead = finite(billing?.perMillion?.cacheRead)
  const cacheWrite = finite(billing?.perMillion?.cacheWrite)
  if (input !== undefined) lines.push(`Input: ${input} per million ${costUnitLabel(billing?.unit || "ai_credits")}`)
  if (output !== undefined) lines.push(`Output: ${output} per million ${costUnitLabel(billing?.unit || "ai_credits")}`)
  if (cacheRead !== undefined) lines.push(`Cached read: ${cacheRead} per million ${costUnitLabel(billing?.unit || "ai_credits")}`)
  if (cacheWrite !== undefined) lines.push(`Cached write: ${cacheWrite} per million ${costUnitLabel(billing?.unit || "ai_credits")}`)
  if (billing?.raw.inputPrice !== undefined) lines.push(`Provider input: ${billing.raw.inputPrice}`)
  if (billing?.raw.outputPrice !== undefined) lines.push(`Provider output: ${billing.raw.outputPrice}`)
  if (billing?.raw.cacheReadPrice !== undefined) lines.push(`Provider cached read: ${billing.raw.cacheReadPrice}`)
  if (billing?.raw.cacheWritePrice !== undefined) lines.push(`Provider cached write: ${billing.raw.cacheWritePrice}`)
  if (billing?.multiplier !== undefined) lines.push(`Billing multiplier: ${billing.multiplier}`)
  if (billing?.discountPercent !== undefined) lines.push(`Discount: ${billing.discountPercent}%`)
  if (context?.total !== undefined) lines.push(`Total context: ${context.total.toLocaleString()} tokens`)
  if (context?.prompt !== undefined) lines.push(`Usable prompt: ${context.prompt.toLocaleString()} tokens`)
  if (context?.output !== undefined) lines.push(`Maximum output: ${context.output.toLocaleString()} tokens`)
  if (billing?.refreshedAt !== undefined) lines.push(`Pricing refreshed: ${new Date(billing.refreshedAt).toLocaleString()}`)
  return lines.length ? lines.join("\n") : "Pricing unknown"
}

export const copilotEffectiveContext = (
  model: CopilotModelDescriptor,
  contextWindow?: { total?: number; prompt?: number; output?: number }
): number | undefined =>
  contextWindow?.prompt ??
  model.promptContextWindow ??
  contextWindow?.total ??
  model.contextWindow ??
  model.totalContextWindow

const compareKnownCost = (
  left: CopilotKnownCost,
  right: CopilotKnownCost
): number => 
{
  if (left.unit !== right.unit) return 0
  if (left.input !== right.input) return left.input - right.input
  if (left.output !== right.output) return left.output - right.output
  const leftCache = left.cacheRead
  const rightCache = right.cacheRead
  if (leftCache === undefined && rightCache !== undefined) return 1
  if (leftCache !== undefined && rightCache === undefined) return -1
  if (leftCache !== undefined && rightCache !== undefined && leftCache !== rightCache) 
{
    return leftCache - rightCache
  }
  return 0
}

export const sortCopilotModels = (
  models: CopilotModelDescriptor[],
  contextWindows?: Record<string, { total?: number; prompt?: number; output?: number }>
): CopilotModelDescriptor[] =>
  [...models].sort((left, right) => 
{
    const leftCost = copilotKnownCost(left.billing)
    const rightCost = copilotKnownCost(right.billing)
    if (leftCost && rightCost) 
{
      const costComparison = compareKnownCost(leftCost, rightCost)
      if (costComparison !== 0) return costComparison
    }
 else if (leftCost && !rightCost) 
{
      return -1
    }
 else if (!leftCost && rightCost) 
{
      return 1
    }
    const leftContext = copilotEffectiveContext(left, contextWindows?.[left.id]) ?? -1
    const rightContext = copilotEffectiveContext(right, contextWindows?.[right.id]) ?? -1
    if (leftContext !== rightContext) return rightContext - leftContext
    const leftLabel = left.name || left.id
    const rightLabel = right.name || right.id
    const nameComparison = leftLabel.localeCompare(rightLabel)
    return nameComparison !== 0 ? nameComparison : left.id.localeCompare(right.id)
  })

export const selectLowestCopilotModel = (
  models: CopilotModelDescriptor[],
  minimumContextTokens = 65536,
  contextWindows?: Record<string, { total?: number; prompt?: number; output?: number }>
): CopilotModelDescriptor | undefined => 
{
  const eligible = models.filter((model) => 
{
    if (model.capabilities?.length && !model.capabilities.includes("chat")) return false
    const context = copilotEffectiveContext(model, contextWindows?.[model.id])
    return context !== undefined && context >= minimumContextTokens
  })
  const sorted = sortCopilotModels(eligible, contextWindows)
  return sorted.find((model) => copilotKnownCost(model.billing) !== undefined)
}
