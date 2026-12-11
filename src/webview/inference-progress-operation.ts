import type { InferenceProgressView } from "../common/types"

export interface InferenceProgressOperationTransition {
  activeOperationId: string | undefined
  progress: InferenceProgressView | undefined
  sameOperation: boolean
}

export const transitionInferenceProgressOperation = (
  activeOperationId: string | undefined,
  nextOperationId: string | undefined,
  progress: InferenceProgressView | undefined
): InferenceProgressOperationTransition => 
{
  const sameOperation = nextOperationId !== undefined && nextOperationId === activeOperationId
  return {
    activeOperationId: nextOperationId,
    progress: sameOperation ? progress : undefined,
    sameOperation
  }
}
