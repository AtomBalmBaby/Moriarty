export interface NativeChatEntry {
  seq: number
  id: string
  kind: string
  role: string
  content: string
  recordedAt: string
}

export interface NativeAgentChatView {
  connected: boolean
  sessionId: string
  sessions: { id: string; title: string; status: string }[]
  history: NativeChatEntry[]
  paused: boolean
  stopped: boolean
  inferenceInFlight: boolean
  toolInFlight: boolean
  pendingResultCount: number
  interventionReason: string
  provider: string
  model: string
  models: string[]
  lastError: string
}

export const emptyNativeAgentChatView = (): NativeAgentChatView => ({
  connected: false,
  sessionId: "",
  sessions: [],
  history: [],
  paused: false,
  stopped: false,
  inferenceInFlight: false,
  toolInFlight: false,
  pendingResultCount: 0,
  interventionReason: "",
  provider: "",
  model: "",
  models: [],
  lastError: ""
})
