export interface CopilotSdkDeltaState {
  messageId: string
  text: string
}

/** Normalize SDK text deltas without rewriting words or relying on text heuristics. */
export class CopilotSdkTextAggregator 
{
  private readonly states = new Map<string, CopilotSdkDeltaState>()

  public delta(messageId: string, deltaContent: string): string 
{
    if (!deltaContent) return ""
    const previous = this.states.get(messageId)
    if (!previous) 
{
      this.states.set(messageId, {
        messageId,
        text: ""
      })
    }
    const state = this.states.get(messageId) as CopilotSdkDeltaState

    state.text += deltaContent
    return deltaContent
  }

  public has(messageId: string): boolean 
{
    const state = this.states.get(messageId)
    return !!state && state.text.length > 0
  }

  public reset(messageId?: string): void 
{
    if (messageId) this.states.delete(messageId)
    else this.states.clear()
  }
}

export class CopilotSdkEventDeduper 
{
  private readonly ids = new Set<string>()

  public first(eventId: unknown): boolean 
{
    if (typeof eventId !== "string" || !eventId) return true
    if (this.ids.has(eventId)) return false
    this.ids.add(eventId)
    if (this.ids.size > 4096) 
{
      const oldest = this.ids.values().next().value as string | undefined
      if (oldest) this.ids.delete(oldest)
    }
    return true
  }

  public reset(): void 
{
    this.ids.clear()
  }
}
