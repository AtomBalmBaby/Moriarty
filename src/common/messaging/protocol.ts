import type { AgentProfileSummary } from "../agents"
import {
  CONVERSATION_EVENT_NAME,
  EMBEDDING_EVENT_NAME,
  EVENT_NAME,
  GITHUB_EVENT_NAME,
  P2P_EVENT_NAME,
  PROVIDER_EVENT_NAME,
  REVIEW_EVENT_NAME,
  TEAM_PLUGINS_EVENT_NAME,
  TEAM_SHARE_EVENT_NAME,
  TODO_EVENT_NAME
} from "../constants"
import type { DiscoveredServer } from "../provider-discovery"
import type {
  TeamApplyRequest,
  TeamApplyResult,
  TeamConnectionRequest,
  TeamOpen,
  TeamPluginsStatus,
  TeamPreview,
  TeamShareBackend,
  TeamShareStatus,
  TeamSignInStart,
  TeamSignInStatus,
  TeamStatus
} from "../team"
import type {
  AnyContextItem,
  ChatCompletionMessage,
  ContextItem,
  Conversation,
  GitHubPr,
  InferenceProgressView,
  LanguageType,
  MentionType,
  ModelCatalogue,
  ReplyChangesView,
  ThemeType,
  TodoItem,
  TodoListSnapshot,
  TodoPriority,
  ToolStepView,
  MoriartyProvider
} from "../types"
import type {
  UiFrameworkEnvelope,
  UiFrameworkPipelineMetrics,
  UiFrameworkBenchmarkResult,
  UiFrameworkRequestInput,
  UiFrameworkResponseInput,
  UiFrameworkSource
} from "../ui-framework/pipeline"

export interface ToolInventoryItem {
  name: string
  description: string
  server: string
  tool: string
}

/**
 * A single channel in the protocol.
 *
 * `Payload` is what the sender puts on the wire. `Reply` is what comes back;
 * `never` marks the channel as fire-and-forget, which makes `request()` on it
 * a compile error rather than a promise that hangs forever.
 */
export interface Channel<Payload = void, Reply = never> {
  payload: Payload
  reply: Reply
}

/** A file to open, optionally scrolled to a range (zero-based, inclusive). */
export interface FileLocation {
  path: string
  startLine?: number
  endLine?: number
}

/** Reading and writing a value in one of the extension's storage scopes. */
export interface ContextValue<T = unknown> {
  key: string
  value: T
}

/** A turn of the conversation as the composer's suggestions are shown it. */
export interface ComposerTurn {
  role: string
  content: string
}

export interface TodoCreateRequest {
  conversationId: string
  requestId: string
  title: string
  details?: string
  priority?: TodoPriority
}

export interface TodoUpdateRequest {
  conversationId: string
  requestId: string
  itemId: string
  expectedVersion: number
  patch: Partial<Pick<TodoItem, "title" | "details" | "status" | "priority" | "blockedReason">>
}

export interface TodoCompleteRequest {
  conversationId: string
  requestId: string
  itemId: string
  expectedVersion: number
}

export interface TodoRenewRequirementRequest {
  conversationId: string
  requestId: string
  itemId: string
}

export interface TodoEvaluateRequest {
  conversationId: string
  itemId: string
}


export interface ChatRequest {
  messages: ChatCompletionMessage[]
  agentSelection?: import("../agents").AgentSelection
  /** Files/symbols the user @-mentioned in the composer. */
  mentions: MentionType[]
  conversationId?: string
  /**
   * Set when the user pressed Continue on a paused, stopped, or step-limited reply. It names the intent, so the
   * host resumes the existing task instead of starting a new one from the message text.
   */
  continuation?: ChatContinuation
}

/**
 * What a streaming event's content means: `"delta"` is newly generated content to append;
 * `"snapshot"` is the whole accumulated body to replace with. Consumers never infer
 * this from the text itself. An event without it predates the contract and is
 * read as a snapshot, which is what it always was.
 */
export type StreamSemantics = "delta" | "snapshot"

export interface UiLabObservationEntry {
  type: string
  data: unknown
  observedAt: number
  sequence: number
  count: number
  firstObservedAt: number
  lastObservedAt: number
  operationId?: string
  coalescedKind: "single" | "exact" | "cumulative" | "meaningful"
  retainedPayloadBytes: number
  updates: UiLabObservationUpdate[]
}

export interface UiLabObservationUpdate {
  sequence: number
  observedAt: number
  kind: "exact" | "cumulative" | "replacement" | "meaningful"
  payloadBytes: number
  textChange?: { field: string; start: number; end: number; inserted: string }
  patch?: Record<string, unknown>
}

export interface UiLabObservationMetrics {
  filteredEntries: number
  unfilteredEntries: number
  replayEvents: number
  filteredPayloadBytes: number
  unfilteredPayloadBytes: number
  replayPayloadBytes: number
  estimatedHeapBytes?: number
}

export interface UiLabObservationFilterConfig {
  cumulativeWindowMs?: number
  exactDuplicateWindowMs?: number
  journalLimit?: number
  unfilteredLimit?: number
}

export interface UiLabHistorySummary {
  id: string
  title: string
  updatedAt?: number
  messageCount: number
}

export interface UiLabReplayEvent {
  id: string
  sequence: number
  recordedAt: number
  type: string
  data: unknown
  fidelity: "recorded" | "reconstructed"
  timingFidelity: "recorded" | "unavailable"
  recordingKind: "event" | "delta" | "checkpoint"
  streamId?: string
  lifecycle?: "start" | "update" | "end" | "boundary"
  baseSequence?: number
  replacement?: boolean
  textChange?: { field: string; start: number; end: number; inserted: string }
  patch?: Record<string, unknown>
}

export interface UiLabReplayFixture {
  id: string
  title: string
  source: "live" | "history" | "imported" | "synthetic"
  createdAt: number
  timingFidelity: "recorded" | "mixed" | "unavailable"
  rawPayloadFidelity: "recorded" | "reconstructed"
  events: UiLabReplayEvent[]
  syntheticGeneration?: UiLabSyntheticGenerationMetadata
}

export interface UiLabSyntheticConfig {
  seed: number
  eventCount: number
  profile: "ordinary" | "reasoning" | "progress" | "tools" | "adversarial"
  payloadBytes: number
  toolCount: number
  todoDepth: number
  nestedDepth: number
  largePayloadCount: number
  malformedJsonCount: number
  cumulativeUpdates: number
  repetitiveUpdates: number
}

export interface UiLabSyntheticGenerationMetadata {
  seed: number
  profile: UiLabSyntheticConfig["profile"]
  config: UiLabSyntheticConfig
}

export interface UiLabSyntheticScenarioSummary {
  id: string
  title: string
  description: string
  profile: UiLabSyntheticConfig["profile"]
  defaults: UiLabSyntheticConfig
}

export interface UiLabSyntheticResult {
  fixture: UiLabReplayFixture
  package: UiLabRecordingPackage
  generationMs: number
  generationBytes: number
  measured: {
    eventCount: number
    payloadBytes: number
    seed: number
  }
}

export interface UiLabPresentationState {
  mode?: "live" | "history" | "replay" | "synthetic"
  replayFixtureId?: string
  replayIndex?: number
  replayPaused?: boolean
  replaySpeed?: number
  playbackMode?: "timing" | "maximum"
  observationDirection?: "newest-first" | "oldest-first"
  observationFilter?: "filtered" | "unfiltered"
  coalesceWindowMs?: number
  largestPayloadsFirst?: boolean
  expandedReplayEventIds?: string[]
  syntheticScenarioId?: string
  syntheticConfig?: UiLabSyntheticConfig
}

export interface UiLabRecordingPackage {
  format: "moriarty-agent-bench-recording"
  formatVersion: 1
  metadata: {
    id: string
    title: string
    source: "live" | "history" | "imported" | "synthetic"
    createdAt: number
    exportedAt: number
    timingFidelity: "recorded" | "mixed" | "unavailable"
    rawPayloadFidelity: "recorded" | "reconstructed"
    syntheticGeneration?: UiLabSyntheticGenerationMetadata
  }
  retention: {
    limit: number
    capturedEventCount: number
    retainedEventCount: number
    truncated: boolean
    droppedEventCount: number
  }
  counts: {
    events: number
    deltas: number
    checkpoints: number
    byType: Record<string, number>
  }
  events: UiLabReplayEvent[]
}

export interface UiLabImportRecordingResult {
  imported: boolean
  title?: string
  error?: string
  fixtureId?: string
  fixture?: UiLabReplayFixture
  diagnostics?: string[]
}

/** The user asked to resume the task the latest reply left off. */
export interface ChatContinuation {
  kind: "continue"
}

export interface ConfigValue<T = unknown> {
  key: string
  value: T
}

export type PromptInstructionsRequest =
  | { action: "inspect"; agentSelection?: import("../agents").AgentSelection }
  | { action: "pick" | "open"; route: "chat" | "intent" }

export interface PromptInstructionSnapshot {
  route: "chat" | "intent"
  mode: "default" | "custom" | "none"
  file?: string
  source?: string
  content: string
  hash: string
  warning?: string
}

export interface PromptInstructionsResponse {
  selectedFile?: string
  chat?: PromptInstructionSnapshot
  intent?: PromptInstructionSnapshot
  chatEffective?: string
  intentEffective?: string
  agentId?: string
  agentWarning?: string
  chatRuntimeContext?: string
  toolGuidance?: string
}

export type AgentRegistryRequest =
  | { action: "list" | "refresh" | "pick" }
  | { action: "add"; path: string; name?: string }
  | { action: "create"; name: string }
  | { action: "open" | "remove"; id: string }
  | { action: "enable"; id: string; enabled: boolean }

/** The outcome of one live request against a provider. */
export interface ProviderTestResult {
  success: boolean
  /** A readable explanation of the failure, from `describeProviderError`. */
  error?: string
  /** Round-trip time of the probe when it succeeded. */
  latencyMs?: number
  /** What came back, e.g. the first few tokens, to show the model is alive. */
  sample?: string
  /** For a Moriarty gateway: the key name the gateway attributed the test to. */
  identity?: string
}

/** Models a provider's endpoint says it serves. */
export interface ProviderModelList {
  models: string[]
  /** Optional human-facing names keyed by the callable model id. */
  labels?: Record<string, string>
  /** Provider-advertised context tiers keyed by model id. */
  contextTiers?: Record<string, string[]>
  /** Provider-advertised context limits keyed by model id. */
  contextWindows?: Record<string, { total?: number; prompt?: number; output?: number }>
  billing?: Record<string, import("../../extension/inference/types").CopilotModelBilling>
  /** When the provider inventory and billing snapshot was refreshed. */
  refreshedAt?: number
  /** Set when the endpoint could not be listed; `models` is then empty. */
  error?: string
}

export interface ChatGPTPlanStatus {
  connected: boolean
  sharing: boolean
  email?: string
  name?: string
  clientId?: string
}

export interface CopilotSdkStatus {
  connected: boolean
  authType?: string
  login?: string
  statusMessage?: string
  signInFlowId?: string
  signInStep?: "open-url" | "awaiting" | "connected" | "cancelled" | "error"
  signInUrl?: string
  needsPlaintextConsent?: boolean
  quota?: unknown
  sdkInstalled?: boolean
  sdkInstalledVersion?: string
  sdkPinnedVersion?: string
  sdkState?: "missing" | "installing" | "updating" | "uninstalling" | "installed" | "error"
  sdkProgress?: number
  sdkPhase?: string
}

/** Reply to add/update: either the stored provider or the field errors. */
export interface ProviderSaveResult {
  success: boolean
  provider?: MoriartyProvider
  errors?: Partial<Record<keyof MoriartyProvider, string>>
}

/** What the embeddings tab shows about the workspace index. */
export interface EmbeddingStatus {
  indexed: boolean
  files: number
  chunks: number
  /** Unix ms of the last completed index run. */
  updatedAt?: number
  /** The embedding model the index was built with. */
  model?: string
  /** The model the active embedding provider uses now. */
  activeModel?: string
  /** The two differ: search will be wrong until the index is rebuilt. */
  modelChanged: boolean
  running: boolean
  workspace?: string
}

/** Live progress of an index run, pushed as files are processed. */
/** One chunk the workspace search handed to the model, as the chat shows it. */
export interface WorkspaceHitSummary {
  /** Workspace-relative path. */
  path: string
  /** Zero-based, inclusive. */
  startLine: number
  endLine: number
  /** Reranker probability that the chunk answers the question, 0..1. */
  score: number
  /** The chunk itself, so the chat can show it without another round trip. */
  content: string
  /** An imports block added under another hit from the file, not a match. */
  kind?: "imports" | "team"
}

/** A candidate that was scored but fell under the threshold. */
export interface WorkspaceNearMiss {
  path: string
  startLine: number
  endLine: number
  score: number
}

export type WorkspaceSearchStage =
  /** `@workspace` was asked for but there is no index to search. */
  | "unavailable"
  | "embedding"
  | "retrieving"
  | "reranking"
  /** Finished with at least one hit. */
  | "done"
  /** Finished; nothing scored above the threshold. */
  | "empty"

/**
 * What the workspace search is doing for the message being answered, and
 * what it found. Pushed once per stage so the chat can narrate the search
 * as it runs, then kept with the reply so the sources stay visible.
 */
export interface WorkspaceSearchReport {
  stage: WorkspaceSearchStage
  /** The question as searched, mentions stripped. */
  query: string
  /** Minimum reranker score a chunk needed. */
  threshold: number
  /** Fused candidates that went to the reranker, once known. */
  candidates?: number
  hits: WorkspaceHitSummary[]
  /** The best candidates that did not make the cut, highest first. */
  nearMisses: WorkspaceNearMiss[]
  /** Set once the search is over. */
  elapsedMs?: number
  /** Something worth telling the user: the embedding server was down, etc. */
  note?: string
}

export interface EmbeddingProgress {
  running: boolean
  phase: "scanning" | "embedding" | "finishing"
  /** Files embedded so far, of those that changed. */
  processed: number
  total: number
  /** Files in flight right now, for the status line. */
  currentFiles: string[]
  startedAt?: number
  /** Set when the run stopped because of a failure. */
  error?: string
  /** Set when the run was cancelled by the user. */
  cancelled?: boolean
}

/** A paired peer-to-peer device as the devices panel shows it. */
export interface P2pDeviceStatus {
  /** The device's public key in hex; also the provider's `deviceId`. */
  id: string
  name: string
  state: "online" | "connecting" | "offline"
  /** Round trip of the last ping while online. */
  latencyMs?: number
  /** Whether the node could reach its Ollama on the last ping. */
  ollamaOk?: boolean
  /** Model names the node reported, most recent first known. */
  models: string[]
  pairedAt: number
  lastSeenAt?: number
  /** Why the device is offline, when known. */
  error?: string
}

/** A device allowed to use this machine's Ollama. */
export interface P2pTrustedPeer {
  id: string
  name: string
  pairedAt: number
  lastSeenAt?: number
  connected: boolean
}

/** This machine as a node: sharing its own Ollama with paired devices. */
export interface P2pHostStatus {
  /** Sharing is switched on and comes back after a restart. */
  enabled: boolean
  running: boolean
  /**
   * Sharing is on but another VS Code window on this machine is the one
   * running the node. Only one window may, or paired devices would reach a
   * random one of them.
   */
  runningElsewhere: boolean
  /** What paired devices see this machine as. */
  name: string
  peerId?: string
  /** UDP port devices reach this computer on; what a firewall rule must allow. */
  port: number
  ollamaUrl: string
  ollamaOk?: boolean
  /** The code to paste on another device, while a pairing window is open. */
  pairingCode?: string
  pairingExpiresAt?: number
  trustedPeers: P2pTrustedPeer[]
  error?: string
}

export interface P2pPairRequest {
  /** The pairing code shown by the node. */
  code: string
  /** What to call this device locally; defaults to the node's own name. */
  name?: string
}

export interface P2pPairResult {
  success: boolean
  device?: P2pDeviceStatus
  error?: string
}

export interface ConversationRename {
  id: string
  title: string
}

export interface PullRequestQuery {
  owner: string | undefined
  repo: string | undefined
}

export interface PullRequestReviewRequest extends PullRequestQuery {
  number: number
  title: string
}

/** What the review tab shows about the open folder's git state. */
export interface LocalReviewStatus {
  isRepository: boolean
  branch: string
  /** Detected merge target, e.g. `origin/main`; absent when none was found. */
  base?: string
  workingTreeFiles: number
  branchFiles: number
  /** Owner and repo parsed from the git remote when it points at GitHub. */
  github?: { owner: string; repo: string }
}

/** The read-only Git status the settings tab may show: what is in force, which layer decided it, and what the host answered for this call. It never carries a credential value, a key path, a helper output, an HTTP header or the tagging opt-out. */
export interface GitStatusDisplay {
  path: string
  source: "defaults" | "config.json"
  mode: string
  plainCommit: string
  /** The destination as it may be shown; a URL that carries a credential is printed without it. */
  remote: string
  branch: string
  setUpstream: boolean
  authMode: string
  /** What the email reference points at, never what it holds. */
  email: string
  human: string
  restrictions: { noCommit: boolean; noPush: boolean }
  /** Whether this call can commit or publish: a permission is not an approval, and a task restriction reads above every preset. */
  approval: { commit: string; push: string }
  publishes: boolean
  problem?: string
}


export interface LocalReviewRequest {
  mode: "working-tree" | "branch"
  /** Overrides the detected base for `branch` mode. */
  base?: string
}

/** A code block sent to a fresh untitled editor. */
export interface NewDocumentRequest {
  content: string
  /** Fence language as written in the markdown (`ts`, `bash`, ...). */
  language?: string
}

/** What to do with a whole-chat export: put it on the clipboard or save it to a file. */
export type EntireChatAction = "copy" | "save"

/** The whole chat as Markdown, built by the webview from its conversation state. */
export interface EntireChatExportRequest {
  action: EntireChatAction
  markdown: string
}

/** An explicit, user-requested rewrite of the composer draft. */
export interface PromptCompileRequest {
  /** Chosen by the webview; cancels and late answers are matched on it. */
  requestId: string
  prompt: string
  history?: ChatCompletionMessage[]
  conversationId?: string
}

/**
 * The compiler's answer. It only ever proposes text for the composer; it
 * never sends a message or plans TODOs.
 */
export type PromptCompileResult =
  | { requestId: string; status: "compiled"; prompt: string }
  | { requestId: string; status: "failed"; error: string }
  | { requestId: string; status: "cancelled" }
  | { requestId: string; status: "disabled" }

/* -------------------------------------------------------------------------- */
/*  webview  ->  extension                                                    */
/* -------------------------------------------------------------------------- */

/** What the composer shows for a provider: the capacity planning uses, what backs that figure, and what the model's own maximum is as the server states it. */
export interface ContextWindowStatus {
  tokens: number
  source: string
  confirmed: boolean
  /** True when nothing a server stated backs `tokens`; a user's figure or the default is an assumption. */
  assumed?: boolean
  /** What `tokens` is a claim about, so it is never read as physical memory or cache occupancy. */
  basis?: "server-confirmed" | "user-setting" | "assumed-default" | "unspecified",
  /** The model's own maximum as the server states it; not what planning uses. */
  advertised?: number
  /** Informational only: a multi-slot server's slot count, never a planning capacity. */
  slots?: number
}

/** The live prompt usage of the running conversation; `counted` is true once the server has reported its own count. */
export interface ContextUsageStatus {
  tokens: number
  counted: boolean
  /** The capacity the request was planned against, as the setting or the server gave it. */
  capacity?: number
  /** Capacity after the reply reserve and estimate margin: what a prompt may take. */
  planningBudget?: number
  /** The configured compaction trigger percent, and that percent as tokens of the context capacity. */
  thresholdPercent?: number
  projectedThreshold?: number
  /** Prompt utilization as a share of the physical context capacity; the consistent denominator. */
  utilizationPercent?: number
  pruningEnabled?: boolean
  projectionReason?: string
  reason?: string
  removedStale?: number
  removedValid?: number
  compactedFavourites?: number
  /** The request as its parts are broken down: the limit, and the prompt tokens in each block. */
  tokenLimit?: number
  systemTokens?: number
  conversationTokens?: number
  toolDefinitionsTokens?: number
  /** The trigger compaction acts at as tokens inside the admission boundary, distinct from the configured figure. */
  effectiveThresholdTokens?: number
  /** Where compaction stops as tokens inside the admission boundary, distinct from the configured figure. */
  effectiveTargetTokens?: number
  /** Why the configured trigger and its stop were reconciled into the admission boundary, when they were. */
  policyReconciliation?: string
}

export interface ClientEvents {
  [EVENT_NAME.moriartyUiFrameworkGetSnapshot]: Channel<{ source?: UiFrameworkSource }, UiFrameworkEnvelope[]>
  [EVENT_NAME.moriartyUiFrameworkGetMetrics]: Channel<void, UiFrameworkPipelineMetrics>
  [EVENT_NAME.moriartyUiFrameworkBenchmark]: Channel<{ eventCount: number; payloadBytes?: number }, UiFrameworkBenchmarkResult>
  [EVENT_NAME.moriartyUiFrameworkRequest]: Channel<UiFrameworkRequestInput, UiFrameworkResponseInput | { error: string }>
  [EVENT_NAME.moriartyUiLabReady]: Channel<void, UiLabObservationEntry[]>
  [EVENT_NAME.moriartyUiLabGetHistory]: Channel<void, UiLabHistorySummary[]>
  [EVENT_NAME.moriartyUiLabGetHistoryConversation]: Channel<string, import("../types").Conversation | undefined>
  [EVENT_NAME.moriartyUiLabGetReplayFixtures]: Channel<void, Array<Omit<UiLabReplayFixture, "events">>>
  [EVENT_NAME.moriartyUiLabGetReplayFixture]: Channel<string, UiLabReplayFixture | undefined>
  [EVENT_NAME.moriartyUiLabGetUnfiltered]: Channel<void, UiLabObservationEntry[]>
  [EVENT_NAME.moriartyUiLabSetObservationFilter]: Channel<UiLabObservationFilterConfig, void>
  [EVENT_NAME.moriartyUiLabGetObservationMetrics]: Channel<void, UiLabObservationMetrics>
  [EVENT_NAME.moriartyUiLabExportRecording]: Channel<void, void>
  [EVENT_NAME.moriartyUiLabCopyRecording]: Channel<void, { copied: boolean; eventCount: number; error?: string }>
  [EVENT_NAME.moriartyUiLabImportRecording]: Channel<void, UiLabImportRecordingResult>
  [EVENT_NAME.moriartyUiLabGetSyntheticScenarios]: Channel<void, UiLabSyntheticScenarioSummary[]>
  [EVENT_NAME.moriartyUiLabGenerateSynthetic]: Channel<UiLabSyntheticConfig, UiLabSyntheticResult>
  [EVENT_NAME.moriartyUiLabGetSyntheticFixtures]: Channel<void, Array<Omit<UiLabReplayFixture, "events">>>
  [EVENT_NAME.moriartyUiLabGetSyntheticFixture]: Channel<string, UiLabReplayFixture | undefined>
  [EVENT_NAME.moriartyUiLabExportSynthetic]: Channel<string, { exported: boolean; error?: string }>
  [EVENT_NAME.moriartyUiLabCopySynthetic]: Channel<string, { copied: boolean; eventCount: number; error?: string }>
  [EVENT_NAME.moriartyUiLabClearSynthetic]: Channel<void, { cleared: number }>
  [EVENT_NAME.moriartyUiLabGetPosition]: Channel<void, "panel" | "editor">
  [EVENT_NAME.moriartyUiLabSetPosition]: Channel<"panel" | "editor", "panel" | "editor">
  [EVENT_NAME.moriartyUiLabGetPresentationState]: Channel<void, UiLabPresentationState>
  [EVENT_NAME.moriartyUiLabSetPresentationState]: Channel<UiLabPresentationState, void>
  [TODO_EVENT_NAME.getList]: Channel<{ conversationId: string }, TodoListSnapshot | undefined>
  [TODO_EVENT_NAME.createItem]: Channel<TodoCreateRequest, TodoListSnapshot>
  [TODO_EVENT_NAME.updateItem]: Channel<TodoUpdateRequest, TodoListSnapshot>
  [TODO_EVENT_NAME.completeItem]: Channel<TodoCompleteRequest, TodoListSnapshot>
  [TODO_EVENT_NAME.renewRequirement]: Channel<TodoRenewRequirementRequest, TodoListSnapshot>
  [EVENT_NAME.moriartyToolInventory]: Channel<void, ToolInventoryItem[]>
  [EVENT_NAME.moriartyGetLocale]: Channel<void, string>
  [EVENT_NAME.moriartyAcceptSolution]: Channel<string>
  [EVENT_NAME.moriartyAgentRegistry]: Channel<AgentRegistryRequest, AgentProfileSummary[]>
  [EVENT_NAME.moriartyPromptInstructions]: Channel<PromptInstructionsRequest, PromptInstructionsResponse>
  [EVENT_NAME.moriartyChatMessage]: Channel<ChatRequest>
  [EVENT_NAME.moriartyCompilePrompt]: Channel<PromptCompileRequest, PromptCompileResult>
  [EVENT_NAME.moriartyCancelPromptCompile]: Channel<{ requestId: string }>
  [EVENT_NAME.moriartyClickSuggestion]: Channel<string>
  /**
   * The rest of the message being typed, as the chat model guesses it from
   * the last few turns; empty when it has no good guess.
   */
  [EVENT_NAME.moriartyComposerSuggest]: Channel<{ draft: string; recent: ComposerTurn[] }, string>
  [EVENT_NAME.moriartyEditDefaultTemplates]: Channel
  [EVENT_NAME.moriartyFileListRequest]: Channel<void, string[]>
  [EVENT_NAME.moriartyGetConfigValue]: Channel<{ key: string }, ConfigValue>
  [EVENT_NAME.moriartyGetContextItems]: Channel
  [EVENT_NAME.moriartyGetContextWindow]: Channel<MoriartyProvider, ContextWindowStatus | null>
  [EVENT_NAME.moriartyGetContextUsage]: Channel<{ conversationId?: string }, ContextUsageStatus | null>
  [EVENT_NAME.moriartyGetGitChanges]: Channel
  /** The read-only Git status for this project, as the host reads it: what is in force, which layer decided it, and what was answered for this call. Never a credential value and never the tagging opt-out. */
  [EVENT_NAME.moriartyGitStatus]: Channel<void, GitStatusDisplay | null>
  [EVENT_NAME.moriartyGetModels]: Channel<void, ModelCatalogue>
  [EVENT_NAME.moriartyGetWorkspaceContext]: Channel<{ key: string }, ContextValue>
  [EVENT_NAME.moriartyGlobalContext]: Channel<{ key: string }, ContextValue>
  [EVENT_NAME.moriartyHideBackButton]: Channel
  [EVENT_NAME.moriartyListTemplates]: Channel<void, string[]>
  [EVENT_NAME.moriartyNewConversation]: Channel
  [EVENT_NAME.moriartyNewDocument]: Channel<NewDocumentRequest>
  [EVENT_NAME.moriartyEntireChatExport]: Channel<EntireChatExportRequest>
  [EVENT_NAME.moriartyNotification]: Channel<string>
  [EVENT_NAME.moriartyOpenFile]: Channel<string | FileLocation>
  [EVENT_NAME.moriartyOpenProviders]: Channel
  [EVENT_NAME.moriartyRemoveContextItem]: Channel<string>
  [EVENT_NAME.moriartyRunInTerminal]: Channel<string>
  [EVENT_NAME.moriartyInsertAtCursor]: Channel<string>
  [EVENT_NAME.moriartySendLanguage]: Channel<void, LanguageType>
  [EVENT_NAME.moriartySendTheme]: Channel<void, ThemeType>
  [EVENT_NAME.moriartySessionContext]: Channel<{ key: string }, ContextValue>
  [EVENT_NAME.moriartySetConfigValue]: Channel<ConfigValue, void>
  [EVENT_NAME.moriartySetGlobalContext]: Channel<ContextValue>
  [EVENT_NAME.moriartySetSessionContext]: Channel<ContextValue>
  [EVENT_NAME.moriartySetWorkspaceContext]: Channel<ContextValue>
  [EVENT_NAME.moriartySidebarReady]: Channel
  /** Interrupts the open operation without ending its task; `operationId` must be the one it is running. */
  [EVENT_NAME.moriartyPauseGeneration]: Channel<{ operationId?: string }>
  [EVENT_NAME.moriartyStopGeneration]: Channel<{ cancelled?: boolean; cancellationReason?: "user" | "host" }>
  [EVENT_NAME.moriartySymbolSearch]: Channel<{ query: string }, ContextItem[]>
  [EVENT_NAME.moriartyTextSelection]: Channel<void, string>
  /**
   * The user's answer to a command waiting in the tool steps; `always`
   * runs that same command without asking from then on.
   */
  [EVENT_NAME.moriartyToolApproval]: Channel<{ id: string; run: boolean; always?: boolean; project?: boolean }>
  /** Stop the command a running tool step is waiting on, and only that. */
  [EVENT_NAME.moriartyToolStop]: Channel<{ id: string }>
  /**
   * A message queued while an agent reply works, offered for the model to
   * read at its next step; without `text`, the offer is taken back. One
   * the model reads comes back as a `said` tool step with the id
   * `said.<id>`; one it never reached stays queued.
   */
  [EVENT_NAME.moriartySteer]: Channel<{ id: string; text?: string }>
  /** The agent's settings in VS Code's settings editor. */
  [EVENT_NAME.moriartyOpenAgentSettings]: Channel
  /** A file an agent reply changed, beside what it was before the reply. */
  [EVENT_NAME.moriartyOpenChange]: Channel<{ id: string; path: string }>
  /**
   * Put an agent reply's changed files (all, or `paths`) back as they
   * were; answers with the changes as they then stand, or why not.
   */
  [EVENT_NAME.moriartyUndoChanges]: Channel<{ id: string; paths?: string[] }, { view?: ReplyChangesView; error?: string }>
  /** Accept one or all remaining changes without editing the workspace. */
  [EVENT_NAME.moriartyAcceptChanges]: Channel<{ id: string; paths?: string[] }, { view?: ReplyChangesView; error?: string }>

  [CONVERSATION_EVENT_NAME.clearAllConversations]: Channel
  [CONVERSATION_EVENT_NAME.getActiveConversation]: Channel
  [CONVERSATION_EVENT_NAME.getConversations]: Channel
  [CONVERSATION_EVENT_NAME.removeConversation]: Channel<Conversation>
  [CONVERSATION_EVENT_NAME.renameConversation]: Channel<ConversationRename>
  [CONVERSATION_EVENT_NAME.saveConversation]: Channel<Conversation | undefined>
  [CONVERSATION_EVENT_NAME.setActiveConversation]: Channel<
    Conversation | undefined
  >

  [EMBEDDING_EVENT_NAME.cancel]: Channel
  [EMBEDDING_EVENT_NAME.embed]: Channel
  [EMBEDDING_EVENT_NAME.rebuild]: Channel
  [EMBEDDING_EVENT_NAME.getStatus]: Channel<void, EmbeddingStatus>

  [PROVIDER_EVENT_NAME.addProvider]: Channel<MoriartyProvider, ProviderSaveResult>
  [PROVIDER_EVENT_NAME.getChatGPTPlanStatus]: Channel<void, ChatGPTPlanStatus>
  [PROVIDER_EVENT_NAME.signInChatGPTPlan]: Channel<void, ChatGPTPlanStatus>
  [PROVIDER_EVENT_NAME.signOutChatGPTPlan]: Channel<void, ChatGPTPlanStatus>
  [PROVIDER_EVENT_NAME.getCopilotSdkStatus]: Channel<void, CopilotSdkStatus>
  [PROVIDER_EVENT_NAME.signInCopilotSdk]: Channel<void, CopilotSdkStatus>
  [PROVIDER_EVENT_NAME.pollCopilotSdkSignIn]: Channel<{ flowId: string }, CopilotSdkStatus>
  [PROVIDER_EVENT_NAME.cancelCopilotSdkSignIn]: Channel<{ flowId: string }, CopilotSdkStatus>
  [PROVIDER_EVENT_NAME.installCopilotSdk]: Channel<void, CopilotSdkStatus>
  [PROVIDER_EVENT_NAME.updateCopilotSdk]: Channel<void, CopilotSdkStatus>
  [PROVIDER_EVENT_NAME.uninstallCopilotSdk]: Channel<void, CopilotSdkStatus>
  [PROVIDER_EVENT_NAME.respondCopilotSdkConsent]: Channel<{ flowId: string; allow: boolean }, CopilotSdkStatus>
  [PROVIDER_EVENT_NAME.previewTeam]: Channel<TeamConnectionRequest, TeamPreview>
  [PROVIDER_EVENT_NAME.applyTeam]: Channel<TeamApplyRequest, TeamApplyResult>
  [PROVIDER_EVENT_NAME.cancelTeam]: Channel
  [PROVIDER_EVENT_NAME.getTeamPolicy]: Channel<void, TeamStatus | null>
  [PROVIDER_EVENT_NAME.leaveTeam]: Channel<void, { removed: number }>
  [PROVIDER_EVENT_NAME.startTeamSignIn]: Channel<{ url: string }, TeamSignInStart>
  [PROVIDER_EVENT_NAME.pollTeamSignIn]: Channel<{ id: string }, TeamSignInStatus>
  /** What an invite link asked the tab to show, once; null when nothing is waiting. */
  [PROVIDER_EVENT_NAME.takeTeamOpen]: Channel<void, TeamOpen | null>
  [PROVIDER_EVENT_NAME.copyProvider]: Channel<MoriartyProvider>
  [PROVIDER_EVENT_NAME.discoverProviders]: Channel<void, DiscoveredServer[]>
  [PROVIDER_EVENT_NAME.exportProviders]: Channel
  [PROVIDER_EVENT_NAME.getActiveChatProvider]: Channel
  [PROVIDER_EVENT_NAME.getActiveEmbeddingsProvider]: Channel
  [PROVIDER_EVENT_NAME.getActiveFimProvider]: Channel
  [PROVIDER_EVENT_NAME.getActiveIntentProvider]: Channel
  [PROVIDER_EVENT_NAME.getAllProviders]: Channel
  [PROVIDER_EVENT_NAME.importProviders]: Channel
  [PROVIDER_EVENT_NAME.listProviderModels]: Channel<
    MoriartyProvider,
    ProviderModelList
  >
  [PROVIDER_EVENT_NAME.removeProvider]: Channel<MoriartyProvider>
  [PROVIDER_EVENT_NAME.resetProvidersToDefaults]: Channel
  [PROVIDER_EVENT_NAME.setActiveChatProvider]: Channel<MoriartyProvider>
  [PROVIDER_EVENT_NAME.setActiveEmbeddingsProvider]: Channel<MoriartyProvider>
  [PROVIDER_EVENT_NAME.setActiveFimProvider]: Channel<MoriartyProvider>
  [PROVIDER_EVENT_NAME.setActiveIntentProvider]: Channel<MoriartyProvider>
  [PROVIDER_EVENT_NAME.testProvider]: Channel<MoriartyProvider, ProviderTestResult>
  [PROVIDER_EVENT_NAME.updateProvider]: Channel<
    MoriartyProvider,
    ProviderSaveResult
  >
  [PROVIDER_EVENT_NAME.useDiscoveredServer]: Channel<
    DiscoveredServer,
    MoriartyProvider[]
  >

  [GITHUB_EVENT_NAME.getPullRequests]: Channel<PullRequestQuery, GitHubPr[]>
  [GITHUB_EVENT_NAME.getPullRequestReview]: Channel<PullRequestReviewRequest>

  [P2P_EVENT_NAME.getDevices]: Channel<void, P2pDeviceStatus[]>
  [P2P_EVENT_NAME.pairDevice]: Channel<P2pPairRequest, P2pPairResult>
  [P2P_EVENT_NAME.refreshDevice]: Channel<string, P2pDeviceStatus | undefined>
  [P2P_EVENT_NAME.removeDevice]: Channel<string>
  [P2P_EVENT_NAME.getHost]: Channel<void, P2pHostStatus>
  [P2P_EVENT_NAME.startHost]: Channel<void, P2pHostStatus>
  [P2P_EVENT_NAME.stopHost]: Channel<void, P2pHostStatus>
  [P2P_EVENT_NAME.newPairingCode]: Channel<void, P2pHostStatus>
  [P2P_EVENT_NAME.removeTrustedPeer]: Channel<string, P2pHostStatus>

  [REVIEW_EVENT_NAME.getLocalStatus]: Channel<void, LocalReviewStatus>
  [REVIEW_EVENT_NAME.reviewLocal]: Channel<LocalReviewRequest>

  [TEAM_SHARE_EVENT_NAME.get]: Channel<void, TeamShareStatus>
  [TEAM_SHARE_EVENT_NAME.start]: Channel<void, TeamShareStatus>
  [TEAM_SHARE_EVENT_NAME.stop]: Channel<void, TeamShareStatus>
  [TEAM_SHARE_EVENT_NAME.setBackend]: Channel<TeamShareBackend, TeamShareStatus>
  [TEAM_SHARE_EVENT_NAME.discover]: Channel<void, TeamShareBackend[]>

  [TEAM_PLUGINS_EVENT_NAME.get]: Channel<void, TeamPluginsStatus>
  /** Opens the gateway's page signed in, on a plugin's page when given its id; whether it opened. */
  [TEAM_PLUGINS_EVENT_NAME.open]: Channel<string | undefined, boolean>
}

/* -------------------------------------------------------------------------- */
/*  extension  ->  webview                                                    */
/* -------------------------------------------------------------------------- */

export interface ServerEvents {
  [EVENT_NAME.moriartyUiFrameworkEvent]: UiFrameworkEnvelope
  [TODO_EVENT_NAME.changed]: TodoListSnapshot
  [EVENT_NAME.moriartyAddMessage]: ChatCompletionMessage | undefined
  [EVENT_NAME.moriartyAgentRegistry]: AgentProfileSummary[]
  [EVENT_NAME.moriartyPromptInstructions]: PromptInstructionsResponse
  [EVENT_NAME.moriartyConfigValueChanged]: ConfigValue
  [EVENT_NAME.moriartyGetConfigValue]: ConfigValue
  [EVENT_NAME.moriartyGetModels]: ModelCatalogue
  [EVENT_NAME.moriartyGetWorkspaceContext]: ContextValue
  [EVENT_NAME.moriartyGlobalContext]: ContextValue
  [EVENT_NAME.moriartyListTemplates]: string[]
  [EVENT_NAME.moriartyNewConversation]: void
  [EVENT_NAME.moriartyExportConversation]: void
  [EVENT_NAME.moriartyExportEntireChat]: EntireChatAction
  [EVENT_NAME.moriartyReplySteps]: ToolStepView[]
  [EVENT_NAME.moriartyShowShortcuts]: void
  /** The reply being written. `content` is what `streamSemantics` says it is: appended deltas, or the whole body. */
  [EVENT_NAME.moriartyOnCompletion]: ChatCompletionMessage & { streamSemantics?: StreamSemantics }
  /** `continuation` counts the automatic turns after the first in one request; `operationId` names the operation. */
  [EVENT_NAME.moriartyOnLoading]: { continuation?: number; operationId?: string } | void
  [EVENT_NAME.moriartyInferenceProgress]: {
    operationId?: string
    requestId?: string
    progress: InferenceProgressView
  }
  /** Reasoning streamed for the turn in progress, as it arrives. `round` names the thinking round the text belongs to; `streamSemantics` says what `text` is. */
  [EVENT_NAME.moriartyOnReasoning]: { round: string; text: string; operationId?: string; streamSemantics?: StreamSemantics }
  [EVENT_NAME.moriartySendLanguage]: LanguageType
  [EVENT_NAME.moriartySendLoader]: string
  [EVENT_NAME.moriartySendTheme]: ThemeType
  [EVENT_NAME.moriartySessionContext]: ContextValue
  [EVENT_NAME.moriartySetLocale]: string
  [EVENT_NAME.moriartySetTab]: string
  /** `paused` ends the operation as a pause: its task can still be continued. */
  [EVENT_NAME.moriartyStopGeneration]: { operationId?: string; cancelled?: boolean; cancellationReason?: "user" | "host"; paused?: boolean }
  [EVENT_NAME.moriartyTextSelection]: string
  [EVENT_NAME.moriartyUpdateContextItems]: AnyContextItem[]
  [EVENT_NAME.moriartyWorkspaceSearch]: WorkspaceSearchReport
  /** The tool steps of the reply being written, whole, each time one changes. */
  [EVENT_NAME.moriartyToolSteps]: ToolStepView[]
  [EVENT_NAME.moriartyNotification]: string

  [CONVERSATION_EVENT_NAME.getConversations]: Record<string, Conversation>
  [CONVERSATION_EVENT_NAME.setActiveConversation]: Conversation | undefined

  [EMBEDDING_EVENT_NAME.getStatus]: EmbeddingStatus
  [EMBEDDING_EVENT_NAME.progress]: EmbeddingProgress

  [PROVIDER_EVENT_NAME.focusProviderTab]: string
  [PROVIDER_EVENT_NAME.getActiveChatProvider]: MoriartyProvider | undefined
  [PROVIDER_EVENT_NAME.getActiveEmbeddingsProvider]: MoriartyProvider | undefined
  [PROVIDER_EVENT_NAME.getActiveFimProvider]: MoriartyProvider | undefined
  [PROVIDER_EVENT_NAME.getActiveIntentProvider]: MoriartyProvider | undefined
  [PROVIDER_EVENT_NAME.getAllProviders]: Record<string, MoriartyProvider>
  [PROVIDER_EVENT_NAME.getTeamPolicy]: TeamStatus | null
  [PROVIDER_EVENT_NAME.openTeam]: TeamOpen

  [GITHUB_EVENT_NAME.getPullRequests]: GitHubPr[]

  [P2P_EVENT_NAME.getDevices]: P2pDeviceStatus[]
  [P2P_EVENT_NAME.getHost]: P2pHostStatus

  [TEAM_SHARE_EVENT_NAME.get]: TeamShareStatus
  [TEAM_PLUGINS_EVENT_NAME.get]: TeamPluginsStatus
}

/* -------------------------------------------------------------------------- */
/*  Derived types                                                             */
/* -------------------------------------------------------------------------- */

export type ClientEventName = keyof ClientEvents
export type ServerEventName = keyof ServerEvents

export type PayloadOf<K extends ClientEventName> = ClientEvents[K]["payload"]
export type ReplyOf<K extends ClientEventName> = ClientEvents[K]["reply"]
export type ServerPayloadOf<K extends ServerEventName> = ServerEvents[K]

/** The subset of client channels that actually answer — see `Channel`. */
export type RequestableEvent = {
  [K in ClientEventName]: [ReplyOf<K>] extends [never] ? never : K
}[ClientEventName]

/** Channels whose payload is `void`, so the caller may omit the argument. */
export type VoidPayloadEvent = {
  [K in ClientEventName]: [PayloadOf<K>] extends [void] ? K : never
}[ClientEventName]

/* -------------------------------------------------------------------------- */
/*  Compile-time guards                                                       */
/* -------------------------------------------------------------------------- */

type EveryName =
  | (typeof EVENT_NAME)[keyof typeof EVENT_NAME]
  | (typeof CONVERSATION_EVENT_NAME)[keyof typeof CONVERSATION_EVENT_NAME]
  | (typeof EMBEDDING_EVENT_NAME)[keyof typeof EMBEDDING_EVENT_NAME]
  | (typeof PROVIDER_EVENT_NAME)[keyof typeof PROVIDER_EVENT_NAME]
  | (typeof GITHUB_EVENT_NAME)[keyof typeof GITHUB_EVENT_NAME]
  | (typeof P2P_EVENT_NAME)[keyof typeof P2P_EVENT_NAME]
  | (typeof REVIEW_EVENT_NAME)[keyof typeof REVIEW_EVENT_NAME]
  | (typeof TEAM_SHARE_EVENT_NAME)[keyof typeof TEAM_SHARE_EVENT_NAME]
  | (typeof TEAM_PLUGINS_EVENT_NAME)[keyof typeof TEAM_PLUGINS_EVENT_NAME]
  | (typeof TODO_EVENT_NAME)[keyof typeof TODO_EVENT_NAME]

/**
 * Every declared name must be used by at least one direction, and no channel
 * may invent a name that is not in the constants. Deleting a constant that is
 * still in the protocol — or adding one nobody speaks — fails the build here.
 */
type Assert<T extends true> = T
type Extends<A, B> = [A] extends [B] ? true : false

export type _NamesAreDeclared = Assert<
  Extends<ClientEventName | ServerEventName, EveryName>
>
export type _NamesAreUsed = Assert<
  Extends<EveryName, ClientEventName | ServerEventName>
>

/**
 * A channel that exists in both directions must agree with itself: the value
 * the extension replies with is the same value it broadcasts unprompted.
 */
export type _RepliesMatchBroadcasts = Assert<
  {
    [K in ClientEventName & ServerEventName]: [ReplyOf<K>] extends [never]
      ? true
      : Extends<ReplyOf<K>, ServerEvents[K]>
  }[ClientEventName & ServerEventName] extends true
    ? true
    : false
>
