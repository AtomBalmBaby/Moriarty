export interface CopilotSdkDeltaState {
  messageId: string
  text: string
}

/** Normalize SDK text deltas without rewriting words or relying on text heuristics. */
export class CopilotSdkTextAggregator {
  private readonly states = new Map<string, CopilotSdkDeltaState>()

  public delta(messageId: string, deltaContent: string): string {
    if (!deltaContent) return ""
    const previous = this.states.get(messageId)
    if (!previous) {
      this.states.set(messageId, {
        messageId,
        text: ""
      })
    }
    const state = this.states.get(messageId) as CopilotSdkDeltaState

    state.text += deltaContent
    return deltaContent
  }

  public reset(messageId?: string): void {
    if (messageId) this.states.delete(messageId)
    else this.states.clear()
  }
}
