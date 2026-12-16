export interface SparseMutationSuccess {
  ok: true
  hash?: string
  lines?: number
  path?: string
  files?: number
  saved?: false
}

export interface MutationResultProjection {
  output: string
  summary: string
  rawOutput: string
  failed?: boolean
  severity?: "success" | "warning" | "error"
  final?: boolean
}

export const sparseMutationSuccess = (
  sparse: SparseMutationSuccess,
  summary: string,
  rich: unknown,
  options: { severity?: "success" | "warning" | "error"; final?: boolean } = {}
): MutationResultProjection => ({
  output: JSON.stringify(sparse),
  summary,
  rawOutput: JSON.stringify(rich),
  severity: options.severity,
  ...(options.final ? { final: true } : {})
})

export const sparseMutationFailure = (
  value: unknown,
  summary: string,
  rich: unknown
): MutationResultProjection => ({
  output: JSON.stringify(value),
  summary,
  rawOutput: JSON.stringify(rich),
  failed: true,
  severity: "error"
})
