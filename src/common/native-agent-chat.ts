export interface NativeChatEntry {
  seq: number
  id: string
  kind: string
  role: string
  content: string
  recordedAt: string
}

export interface NativeAgentProviderOption
{
  id: string
  label: string
  model: string
  type: string
}
export interface NativeAgentChatView {
  connected: boolean
  sessionId: string
  sessions: { id: string; title: string; status: string }[]
  history: NativeChatEntry[]
  paused: boolean
  stopped: boolean
  state: string
  deliveredRequestCount: number
  pendingResultCount: number
  // Committed tool results whose delivery has not yet been arranged:
  // withheld results await the operator's delivery decision.
  pendingResultIds: string[]
  pendingInvocationIds: string[]
  interventionReason: string
  provider: string
  model: string
  models: string[]
  lastError: string
  providers: NativeAgentProviderOption[]
}

export const emptyNativeAgentChatView = (): NativeAgentChatView => ({
  connected: false,
  sessionId: "",
  sessions: [],
  history: [],
  paused: false,
  stopped: false,
  state: "",
  deliveredRequestCount: 0,
  pendingResultCount: 0,
  pendingResultIds: [],
  pendingInvocationIds: [],
  interventionReason: "",
  provider: "",
  model: "",
  models: [],
  providers: [],
  lastError: ""
})
