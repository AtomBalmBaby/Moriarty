export type CopilotSdkTextShape = "incremental" | "cumulative"

export interface CopilotSdkDeltaState {
  messageId: string
  shape: CopilotSdkTextShape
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
        shape: "incremental",
        text: ""
      })
    }
    const state = this.states.get(messageId) as CopilotSdkDeltaState

    if (state.text && deltaContent.startsWith(state.text)) {
      state.shape = "cumulative"
      const suffix = deltaContent.slice(state.text.length)
      state.text = deltaContent
      return suffix
    }

    if (state.shape === "cumulative") {
      if (state.text.startsWith(deltaContent)) return ""
      if (deltaContent.startsWith(state.text)) {
        const suffix = deltaContent.slice(state.text.length)
        state.text = deltaContent
        return suffix
      }
    }

    state.shape = "incremental"
    state.text += deltaContent
    return deltaContent
  }

  public completed(messageId: string, content: string): string {
    const state = this.states.get(messageId)
    if (!state) return content
    if (state.shape === "cumulative") {
      if (content.startsWith(state.text)) return ""
    }
    if (state.text && content === state.text) return ""
    if (state.text && content.startsWith(state.text)) return ""
    return ""
  }

  public reset(messageId?: string): void {
    if (messageId) this.states.delete(messageId)
    else this.states.clear()
  }
}
