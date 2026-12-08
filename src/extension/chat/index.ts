import { createHash, randomUUID } from "crypto"
import { promises as fs } from "fs"
import os from "os"
import path from "path"
import { ExtensionContext, RelativePattern, Uri, window, workspace } from "vscode"

import type { AgentSelection } from "../../common/agents"
import { AGENT_SELECTION_STORAGE_KEY, AGENT_STARTUP_SELECTION_SETTING, agentStepLimit, agentStepLimitNotice, isAgentSelectionEnabled, LAST_AGENT_SELECTION_STORAGE_KEY, normalizeAgentSelection, normalizeAgentStartupSelection, resolveAgentSelection, resolveStartupAgentSelection } from "../../common/agents"
import { cleanModelSuggestion, composerSuggestionMessages } from "../../common/composer-predict"
import {
  ACTIVE_CONVERSATION_STORAGE_KEY,
  API_PROVIDERS,
  ASSISTANT,
  CONTINUATION_PREFIX,
  CONVERSATION_EVENT_NAME,
  EVENT_NAME,
  EXTENSION_CONTEXT_NAME,
  GLOBAL_STORAGE_KEY,
  SYSTEM,
  TODO_EVENT_NAME,
  USER,
  WEBUI_TABS
} from "../../common/constants"
import { selectLowestCopilotModel } from "../../common/copilot-model-pricing"
import {
  feedbackProviderSelection,
  findProviderBySelection,
  isFeedbackEnabled,
  isPromptCompilerEnabled,
  isPromptCompilerTraceEnabled,
  isToolRequestTraceEnabled,
  promptCompilerMaxTurns,
  promptCompilerProviderSelection,
  RoleSelection
} from "../../common/feedback-settings"
import { formatCount, logger, redact } from "../../common/logger"
import type { AgentLifecycleState, AuthorizationSnapshot, ExecutionId, HostEventId, ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import { isContinuationText, isResumableReply, requestBehindContinuation } from "../../common/messaging/chat-continuation"
import type { ChatContinuation, ComposerTurn, ContextWindowStatus, GitStatusDisplay, PromptCompileRequest, PromptCompileResult, ToolInventoryItem } from "../../common/messaging/protocol"
import { isOpenAICompatibleProvider, normalizeReasoningEffort } from "../../common/provider-validation"
import type { TeamAgentPolicy } from "../../common/team"
import { currentTeamPolicy, currentTeamState } from "../../common/team-policy"
import { kebabToSentence } from "../../common/text"
import type { TodoListSnapshot } from "../../common/types"
import {
  ChatCompletionMessage,
  Conversation,
  ExecutionDiagnostic,
  MentionType,
  ReplyChangesView,
  ReplyTask,
  TwinnyProvider
} from "../../common/types"
import { composeAgentPrompt } from "../agents/prompt"
import type { LoadedAgent } from "../agents/registry"
import { AgentRegistry } from "../agents/registry"
import { agentToolSelectionDiagnostic, projectTaskRelevantTools, resolveAgentToolSelection } from "../agents/tool-selection"
import { CompletedDelivery, type HostEventStore,sqliteHostEventStore } from "../command/completion-delivery"
import { type CommandConfigSource,createCommandConfigSource, DEFAULT_COMMAND_CONFIG } from "../command/config"
import { CommandEvidenceAdapter } from "../command/evidence-adapter"
import { storeEvidenceWriter } from "../command/evidence-writer"
import { ManagedExecutionEngine } from "../command/managed-execution"
import { project } from "../context/projector"
import { readProjectorSettings } from "../context/settings"
import { diagnosticCategoryEnabled, diagnosticEvent, setDiagnosticStorageDirectory } from "../diagnostics"
import type { EditorVisibility } from "../edit/line-edit"
import type { ChatEditMode } from "../edit/service"
import { WorkspaceSearch } from "../embeddings/search"
import { GenerationRun, GenerationTracker } from "../generations"
import { contentDigest, createGitBaselineStore, type GitBaselineStore } from "../git/baseline"
import { createGitConfigSource, type GitConfigSource, type GitUserPreferences } from "../git/config"
import {
  createGitOwnershipStore,
  factFromEditOperation,
  factFromSourceSave,
  factsFromCommandSnapshot,
  factsFromReplyChangeRecord,
  type GitOwnershipStore
} from "../git/ownership"
import { decideGitCall, gitProblemDisplay, gitStatusDisplay, readTaskRestrictions } from "../git/policy"
import type { GitServiceOptions } from "../git/service"
import type { ChatRequest } from "../inference"
import { inferenceProgressSignature, isCancelled, isRetryableProviderFailure, readReply, readText, repetitionConfigFrom, resolveAgentInferenceProvider, resolveInferenceProvider } from "../inference"
import {
  CHAT_CONTEXT_FALLBACK_SETTING,
  CHAT_CONTEXT_WINDOW_SETTING,
  contextCapacityOf,
  forgetContextWindows,
  knownContextCapacity,
  rememberContextProbe,
  serverProbeOf
} from "../inference/context-window"
import { ExtensionBridge } from "../messaging/bridge"
import { PromptInstructionResolver } from "../prompts/instructions"
import { Base } from "../providers/base"
import { resolveProviderEndpoint } from "../providers/endpoint"
import { describeProviderError, describeProviderErrorPlain, stripThinking } from "../providers/errors"
import { ProviderStore } from "../providers/store"
import { TemplateProvider } from "../templates/provider"
import type { CurrentEvidenceResolver } from "../todos/current-resolution"
import { checkDelivery } from "../todos/delivery"
import { type SourceEvent } from "../todos/dependency-index"
import { EVIDENCE_BUDGET, fitForSection, projectEvidence, renderRecentObservations, renderRequiredEvidence, unresolvedFailures } from "../todos/evidence-context"
import type { FavouriteService } from "../todos/favourites"
import { type AcceptedFactStatus, assessProvenTodo, type CurrentSource, dependenciesComplete, evaluateTodoReview, EVIDENCE_CHECK_TOOL, type EvidenceAssessment, evidenceCheckRecord, evidencePreflight, feedbackContext, hostDecidesReview, isEvidenceFirstRequest, renderEvidencePreflight, reviewCandidates, taskHasVerifiedMutation, taskRequiresWorkspaceChanges, TodoEvaluationProviderError, todoObservationSystemPrompt, todoReviewInput, todoReviewSystemPrompt } from "../todos/feedback"
import { authoritativeExecutionReport, renderPlanContext } from "../todos/plan-context"
import { createDocumentSource, DocumentSource } from "../todos/project-config"
import { currentProjectTodoStorage } from "../todos/project-storage"
import { editDigest, PROJECT_FINGERPRINT, TodoRepository } from "../todos/repository"
import { toPosixPath } from "../todos/source-roots"
import { SourceValidityBoundary } from "../todos/source-validity"
import { SqliteFile } from "../todos/sqlite"
import type { GitDurableBackend, GitTaskRestrictions } from "../todos/types"
import { EditOperationStatus, RUNTIME_INVENTORY_TOOL, TodoEvaluation, TodoListRequest, TodoWriteRequest, UnresolvedEditOperation } from "../todos/types"
import { abeEncodingInstructions, AbePolicy, AbeProfile, AbeProviderModelConfig, resolveAbeEncodingDescription, resolveAbePolicy } from "../tools/abe"
import { AccessStore } from "../tools/access-grants"
import { currentAccessHostKey } from "../tools/access-host"
import { createAccessPreflight } from "../tools/access-preflight"
import { type ContextCapacity, type ContextDiagnostics, type ContextUsage, ContextUsageStore, FALLBACK_CONTEXT_TOKENS, TokenEstimator, usageForDisplay } from "../tools/budget"
import { formatContextLog, formatCountedTokens, formatFullRequestTrace, formatRequestBreakdown, type FullRequestPayload, type RequestBreakdown } from "../tools/context-breakdown"
import { evidenceTools, storedResultAnswerer, withEvidenceTools } from "../tools/evidence"
import { DEFAULT_MAX_STEPS, describeResultBudget, GENERATION_LIMIT_DEFAULTS, generationLimitsFrom, GenerationStopped, pause, type ToolLoopOptions,ToolLoopUsage, toolModeFor, withTools } from "../tools/loop"
import type { McpToolSpec } from "../tools/mcp"
import { insideGitRepository } from "../tools/more"
import type { GitHostCallDecision, GitOperationRequest } from "../tools/operation-authorization"
import { type ToolCall, toolDefinition } from "../tools/protocol"
import type { FingerprintCandidates } from "../tools/source-resolver"
import { type TodoToolOptions, todoTools, todoWorkspaceTools } from "../tools/todos"
import { toolInstructionCatalog } from "../tools/tool-instructions"
import { WorkspaceView } from "../tools/view"
import type { ToolResult } from "../tools/workspace"
import { readFileSettings, ToolExtras, WorkspaceSearchProvider, WorkspaceTools, workspaceTools } from "../tools/workspace"
import { getLanguage } from "../utils"

import { chatAccessApprover, pickAlwaysGrantsToRevoke } from "./access-approval"
import { ChatContextBuilder } from "./context"
import { ContextEntry, formatContextEntries } from "./context-files"
import { type DeletionAuthorizationContext,DestructiveApprovalStore } from "./destructive-approvals"
import { allIntentTasksComplete, classifyUnresolvedPlan, continuationContext, ExecutionReconciliationController, observationReference, unresolvedPlanMessage } from "./execution-reconciliation"
import { ChildTodoReviewer, FeedbackGate, FeedbackPlanner, type FeedbackPlanOutcome, reconcileAdministrativeCriteria, userRequestsTodoCreation } from "./feedback-planner"
import { ChatGeneration } from "./generation"
import { GitApprovalStore } from "./git-approval-store"
import { McpHost } from "./mcp-host"
import { OperationLifecycle } from "./operation-lifecycle"
import { notifyApprovalRequired, notifyOperationTerminal, operationNotificationConfig,OperationNotifier } from "./operation-notifications"
import { PROMPT_COMPILER_PROTOCOL, PromptCompiler, PromptCompilerTraceRecord } from "./prompt-compiler"
import {
  DEFAULT_REASONING_INTERRUPTION_CONFIG,
  parseReasoningInterruptionConfig,
  ReasoningInterruptionConfig,
  ReasoningInterruptionMetrics
} from "./reasoning-interruption"
import { RegisteredToolInventory } from "./registered-tools"
import { ChangeStore, hydrateConversationChanges, ReplyChanges, viewOf } from "./reply-changes"
import { ReplyChangesEditor } from "./reply-changes-editor"
import { type RoleReply, type RoleResolution, structuredReply } from "./role-inference"
import { DiagnosticRegressionMonitor, SafeEditCheckpoints } from "./safe-edit-recovery"
import { isRecordableToolResult, recordToolResult, reportRecordFailure, type ToolResultRecorder } from "./tool-evidence"
import {
  ABSENT_DIGEST,
  ChatCommandMode,
  ChatCommandPlace,
  createSafeEditCheckpoints,
  EditCommandRunner,
  EditOperationLedger,
  editorEdits,
  editorHint,
  editorKnowledge,
  EditRecoveryNotice,
  indexSearch,
  isEditOperationInFlight,
  managedTerminalCommands,
  normalCommand,
  openDocumentText,
  openDocumentVersion
} from "./tool-sinks"
import { ToolSteps } from "./tool-steps"
import { buildChatTurn } from "./turn"

export type { EvidenceProjectionFacts } from "../todos/types"

/** Templates whose answer benefits from `@workspace`-style lookups. */
const TEMPLATES_WITH_RAG = ["explain"]
/** Room for a sentence of the composer's grey text, and no more. */
const SUGGESTION_MAX_TOKENS = 32
/** Whether the team's rules leave the developer's MCP servers to agent mode. */
const mcpAllowed = (team: TeamAgentPolicy | undefined) => team?.commands !== "off" && team?.mcp !== "off"

/**
 * Identifies this extension host as the owner of the edits it dispatches. Another VS Code window is another host, so
 * an edit it started is never settled here as absent.
 */
const hostEditOwnerId = randomUUID()

/** How long an agent reply waits for the team's policy to be re-read. */
const POLICY_REFRESH_WAIT_MS = 1500
const PROVIDER_RESUME_DELAY_MS = 1000
const DEFAULT_RESULT_CHARS = 100_000
const MIN_RESULT_CHARS = 10_000
const MAX_RESULT_CHARS = 200_000
const clampNumericSetting = (value: number | undefined, min: number, max: number, fallback: number) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

const normalizeText = (value: unknown): string => {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .map((entry) => normalizeText(entry))
      .filter(Boolean)
      .join("\n")
  }
  if (value && typeof value === "object") {
    return JSON.stringify(value)
  }
  return String(value ?? "")
}

const stableMessageKey = (message: ChatCompletionMessage, fallbackIndex: number) => {
  const base = normalizeText(
    message.prompt ?? message.originalPrompt ?? message.content ?? ""
  )
  return message.id ?? `${message.role}:${fallbackIndex}:${base.slice(0, 80).replace(/\s+/g, " ").trim()}`
}

export const summarizeIntentHistory = (history: ChatCompletionMessage[] = [], maxLevels = 3) => {
  if (maxLevels <= 0 || history.length === 0) {
    return {
      maxLevels,
      pairs: [] as Array<{
        prompt: string
        response: string
        promptLength: number
        responseLength: number
        userId?: string
        assistantId?: string
        status: "complete"
      }>
    }
  }

  const pairs: Array<{
    prompt: string
    response: string
    promptLength: number
    responseLength: number
    userId?: string
    assistantId?: string
    status: "complete"
  }> = []
  let pendingUser: ChatCompletionMessage | undefined
  const seen = new Set<string>()

  for (const [index, message] of history.entries()) {
    if (message.role === USER) {
      const key = stableMessageKey(message, index)
      if (seen.has(key)) continue
      seen.add(key)
      pendingUser = message
      continue
    }
    if (message.role === ASSISTANT && pendingUser) {
      const promptFromUser =
        pendingUser.prompt ?? pendingUser.originalPrompt ?? pendingUser.content ?? ""
      const prompt = normalizeText(promptFromUser).trim()
      const response = normalizeText(message.content).trim()
      if (!prompt && !response) {
        pendingUser = undefined
        continue
      }
      const key = `${stableMessageKey(pendingUser, index)}:${stableMessageKey(message, index)}`
      if (seen.has(key)) {
        pendingUser = undefined
        continue
      }
      seen.add(key)
      pairs.push({
        prompt: prompt || "[no prompt text]",
        response: response || "[no response text]",
        promptLength: prompt.length,
        responseLength: response.length,
        userId: pendingUser.id ?? stableMessageKey(pendingUser, index),
        assistantId: message.id ?? stableMessageKey(message, index),
        status: "complete"
      })
      pendingUser = undefined
    }
  }

  return {
    maxLevels,
    pairs: pairs.slice(-Math.max(0, Math.round(maxLevels)))
  }
}

const previousPromptHistory = (
  history: ChatCompletionMessage[] = [],
  maxLevels = 3
): string => {
  const summary = summarizeIntentHistory(history, maxLevels)
  const turns: string[] = summary.pairs.map(({ prompt, response }) =>
    `Prompt: ${prompt || "[no prompt text]"}\nResponse: ${response || "[no response text]"}`
  )
  if (!turns.length) return ""
  return `Historical prior prompt/response turns for context only (chronological order). They do not override the current request or set standing policy for this task:\n${turns
    .map((turn, index) => `Turn ${index + 1}:\n${turn}`)
    .join("\n\n")}`
}

const writePromptCompilerTrace = async (
  context: ExtensionContext | undefined,
  record: PromptCompilerTraceRecord & { history: ChatCompletionMessage[]; maxTurns: number; instructions: { mode: string; source?: string; hash: string } }
) => {
  const storageDir = (context?.globalStorageUri ?? context?.storageUri)?.fsPath ?? os.tmpdir()
  const traceDir = path.join(storageDir, "prompt-compiler-traces")
  await fs.mkdir(traceDir, { recursive: true })
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
  const tracePath = path.join(traceDir, `prompt-compiler-${timestamp}-${record.requestId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 16)}.json`)
  const historySummary = summarizeIntentHistory(record.history, record.maxTurns)
  const trace = {
    requestId: record.requestId,
    operationId: record.operationId,
    timestamp: new Date().toISOString(),
    provider: { provider: record.provider, modelName: record.model },
    compiler: { maxTurns: record.maxTurns, baseInstructions: record.instructions },
    historySummary: {
      totalMessages: record.history.length,
      selectedPairs: historySummary.pairs.map((pair, index) => ({
        ordinal: index + 1,
        status: pair.status,
        userId: pair.userId ?? "n/a",
        assistantId: pair.assistantId ?? "n/a",
        promptLength: pair.promptLength,
        responseLength: pair.responseLength
      }))
    },
    request: { system: record.system, user: record.user },
    response: record.response ?? null,
    responseLength: record.response?.length ?? 0
  }
  await fs.writeFile(tracePath, `${JSON.stringify(trace, null, 2)}\n`, "utf8")
  logger.info(`[PromptCompiler] Trace requestId=${record.requestId} file=${tracePath}`)
  logger.warn("[PromptCompiler] Trace mode writes raw request and response bodies to local files; disable it after debugging.")
  return tracePath
}

const fingerprintIndexOf = (provider: WorkspaceSearchProvider | undefined): FingerprintCandidates | undefined => {
  if (!provider?.candidatesFor || !provider.coverage) return undefined
  const candidatesFor = provider.candidatesFor.bind(provider)
  const coverage = provider.coverage.bind(provider)
  return {
    candidatesFor,
    coverage
  }
}

/**
 * The chat feature's front door.
 *
 * Takes what the webview or a command hands over, turns it into the
 * messages the model is sent (`buildChatTurn`, with `ChatContextBuilder`
 * for the context) and runs them (`ChatGeneration`) against whichever
 * provider the inference layer resolves. Holds the running conversation,
 * replies included, between turns.
 */
export class Chat extends Base {
  private _conversation: ChatCompletionMessage[] = []
  private readonly _backgroundRuns = new Set<GenerationRun>()
  private _suggestion?: GenerationRun
  private readonly _bridge: ExtensionBridge
  private readonly _context: ChatContextBuilder
  private readonly _generation: ChatGeneration
  private _executionAbort?: AbortController
  /** The request this reply answers; it selects which accepted facts are most relevant to show. */
  private _replyText = ""
  private _activeExecution?: ExecutionReconciliationController
  /** Tasks are complete but the reply was withheld; the correction turn is checked against the same intent. */
  private _awaitingDelivery?: { execution: ExecutionReconciliationController; intent: NonNullable<Awaited<ReturnType<TodoRepository["getActiveIntentContext"]>>> }
  private readonly _search: WorkspaceSearch | undefined
  private readonly _workspaceSearch: WorkspaceSearchProvider | undefined
  /** Stage 4: the host's source changes are forwarded to the repository's dependency index. */
  private readonly _sourceEventSubscriptions: { dispose(): void }[] = []
  private readonly _agents: AgentRegistry
  private _requestAgentSelection: AgentSelection = "off"
  private _activeAgent?: LoadedAgent
  private _activeMcpTools: McpToolSpec[] = []
  private _missingMcpCapabilities: string[] = []
  private _agentToolDiagnostic?: string
  private readonly _runtimeInventorySignatures = new Map<string, string>()
  private readonly _warnedCapacity = new Set<string>()
  /** The running conversation's live prompt usage, read by the composer's bar. */
  private readonly _contextUsage = new ContextUsageStore()
  private readonly _steps: ToolSteps
  /** The files outside the workspace the user has allowed: once and session in memory, always in global storage. */
  private readonly _stepLimitOperations = new Set<string>()
  private readonly _accessStore: AccessStore
  private readonly _destructiveApprovals: DestructiveApprovalStore
  private readonly _gitApprovals: GitApprovalStore
  /** Repository identity captured by the original Git approval request, not inferred again when the webview answers it. */
  private _pendingGitApprovalRequest?: GitOperationRequest
  private readonly _stopSubscription: { dispose(): void }
  /** What agent replies changed, kept so each can be compared or undone from the chat. */
  private _changes?: { store: ChangeStore; editor: ReplyChangesEditor }
  /** The active recovery checkpoints for Keep/Keep All reclamation. */
  private _safeEditCheckpoints?: SafeEditCheckpoints
  /** The MCP servers in the user's settings, running for this chat. */
  private readonly _mcp = new McpHost(
    () => this.config.get<Record<string, unknown>>("chatToolsMcpServers", {}),
    () => this.workspaceRoot()
  )
  /** A typed message's context is being gathered; its reply has not started. */
  private _preparing = false
  /** Whether the user's latest message directly asked for a TODO. Mycroft cannot set this. */
  private _userRequestsTodo = false
  /** The host evidence preflight for this turn's explicit evidence-first request, injected into every request of the turn. */
  private _evidencePreflight: string | undefined
  private _editRecoveryNotes: string[] = []
  private _editOwnerHeartbeat?: ReturnType<typeof setInterval>
  private _reasoningInterruptionHeartbeat?: ReturnType<typeof setInterval>
  private _reasoningInterruptionSource?: DocumentSource
  private _reasoningInterruptionConfig: ReasoningInterruptionConfig = { ...DEFAULT_REASONING_INTERRUPTION_CONFIG }
  private _lastReasoningInterruptionProblem?: string
  /** Request ID of this turn's accepted-evidence preflight, recorded as a host observation once a task is active. */
  private _evidencePreflightCheck: string | undefined
  /** Open operations (planning, replies, reviews, continuations); Stop stays available while any is open. */
  private readonly _lifecycle: OperationLifecycle
  private readonly _operationNotifier = new OperationNotifier(
    () => {
      const settings = workspace.getConfiguration("twinny")
      return operationNotificationConfig(
        workspace.isTrusted,
        settings,
        window.state.focused,
        !!workspace.workspaceFolders?.some((folder) => folder.uri.scheme !== "file")
      )
    },
    logger
  )
  private _lastInferenceProgressSignature?: string
  /** The last operation the user paused; its reply carries that as a continuable task. */
  private _interrupted?: string
  /**
   * Messages the user queued while an agent reply works, offered for the
   * model to read at its next step. Only taken while that reply runs: one
   * offered too late stays the webview's, to send as a turn of its own.
   */
  private _steering: { id: string; text: string }[] = []
  private _steerable = false
  /** Aborted when this chat goes: the commands it started end with it. */
  private readonly _lifetime = new AbortController()
  private readonly _generations: GenerationTracker
  private readonly _extensionContext: ExtensionContext
  private readonly _promptInstructions: PromptInstructionResolver
  private readonly _todoRepository?: TodoRepository
  /** Runs editor commands for file edits; tests substitute it to control the command boundary. */
  private readonly _editCommands?: EditCommandRunner
  /** Identifies the edits this controller dispatches; defaults to the extension host. */
  private readonly _editOwnerId: string
  private _activeConversationId?: string
  private readonly _conversationModelSelections = new Map<string, { providerId: string; modelName: string }>()
  /** Explicit draft rewriting; independent of Feedback and of sending. */
  private readonly _promptCompiler: PromptCompiler
  /** TODO planning on the Feedback provider, alongside each agent turn. */
  private readonly _feedbackPlanner: FeedbackPlanner
  /** Holds an agent turn until its message's Feedback plan is synchronized. */
  private readonly _feedbackGate: FeedbackGate
  /** Reviews agent-proposed child TODOs on the Feedback provider. */
  private readonly _childReviewer: ChildTodoReviewer
  /** Stage 7's Git stores for this project, read through the settings reader the chat shares with the tools. */
  private readonly _gitConfigSource: GitConfigSource
  private readonly _gitBaselines: GitBaselineStore
  private readonly _gitOwnership: GitOwnershipStore
  private _managedEngine?: ManagedExecutionEngine
  private _managedConfigSource?: CommandConfigSource
  private _managedEvidenceAdapter?: CommandEvidenceAdapter
  private _managedEngineWaitSubscription?: () => void
  private _hostEventStore?: HostEventStore
  private _hostDelivery?: CompletedDelivery
  private _hostEventInputs: string[] = []
  private _lastDeliveredPlanContext: string | undefined
  private _pendingHostEventIds: HostEventId[] = []
  private _managedLifecycleState: AgentLifecycleState = "idle"
  private readonly _managedWaitRegistrations = new Map<string, {
    executionIds: readonly ExecutionId[]
    condition: "one" | "any" | "all"
    scope: ManagedCommandScope
    operationId: string
    authorization: AuthorizationSnapshot
    lifecycle: AgentLifecycleState
  }>()
  private _managedWaitFinalization?: { executionIds: readonly ExecutionId[]; promise: Promise<void>; resolve: () => void }
  /** What this chat's own tool calls wrote, keyed by path and conversation. Entries expire so an old
   * operation cannot attribute a later human save merely because both happen to restore the same bytes. */
  private readonly _agentOperationWrites = new Map<string, { conversationId: string; digest: string; expiresAt: number }>()
  /** The observations this chat recorded for a call, so a repeated call can name the one already recorded for it. */
  private readonly _recordedObservations = new Map<string, string>()

  constructor(
    generations: GenerationTracker,
    templateDir: string | undefined,
    extensionContext: ExtensionContext,
    bridge: ExtensionBridge,
    search: WorkspaceSearch | undefined,
    agents: AgentRegistry = new AgentRegistry(extensionContext),
    todoRepository?: TodoRepository,
    workspaceSearch?: WorkspaceSearchProvider,
    editCommands?: EditCommandRunner,
    editOwnerId: string = hostEditOwnerId
  ) {
    super(extensionContext)
    setDiagnosticStorageDirectory(extensionContext.globalStorageUri.fsPath)
    this._generations = generations
    this._extensionContext = extensionContext
    this._todoRepository = todoRepository
    if (todoRepository) {
      this._hostEventStore = sqliteHostEventStore(todoRepository.sqliteFile())
      this._hostDelivery = new CompletedDelivery({
        store: this._hostEventStore,
        evidenceFinalized: async (executionId) => {
          const record = await this._managedEvidence()?.retrieve(executionId as never)
          return {
            finalized: !!record?.observationId && !!record.status && !["accepted", "queued", "starting", "running"].includes(record.status),
            reason: record?.reason
          }
        }
      })
    }
    this._editCommands = editCommands
    this._editOwnerId = editOwnerId
    this._promptInstructions = new PromptInstructionResolver(extensionContext)
    void this.loadToolInstructionOverrides()
    extensionContext.subscriptions.push(
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("twinny.toolInstructions") || event.affectsConfiguration("twinny.toolInstructionsProjectOverridesEnabled")) {
          void this.loadToolInstructionOverrides()
        }
      })
    )
    const instructionWatcher = workspace.createFileSystemWatcher("**/.twinny/tool-instructions.json")
    instructionWatcher.onDidCreate(() => void this.loadToolInstructionOverrides())
    instructionWatcher.onDidChange(() => void this.loadToolInstructionOverrides())
    instructionWatcher.onDidDelete(() => void this.loadToolInstructionOverrides())
    extensionContext.subscriptions.push(instructionWatcher)
    this._bridge = bridge
    this._search = search
    this._agents = agents
    this._workspaceSearch = workspaceSearch
    // Stage 4's wiring point: an event names what an operation reported. The index records it for a path this
    // project already recorded as a source; it decides no state, and a path outside the roots names nothing.
    workspaceSearch?.observeSourceEvents?.((event) => this.recordSourceEvent(event))
    this._sourceEventSubscriptions.push(workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.scheme !== "file") return
      const absolute = path.normalize(event.document.uri.fsPath)
      const entry = this._agentOperationWrites.get(absolute)
      if (!entry) return
      if (entry.conversationId !== this._activeConversationId || contentDigest(event.document.getText()) !== entry.digest)
        this._agentOperationWrites.delete(absolute)
    }))
    this._sourceEventSubscriptions.push(workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme !== "file") return
      const absolute = path.normalize(document.uri.fsPath)
      this.recordSourceEvent({ path: toPosixPath(absolute), reason: "source_modified", origin: "editor_save" })
      const conversationId = this._activeConversationId
      if (!conversationId) return
      const reading = this._gitOwnership.for(conversationId)
      if ("code" in reading) return
      // Who wrote what the editor saved. What the agent's own tool call wrote stays its contribution even when
      // it ran only because the user approved it; a save that did not write what the agent wrote is the user's,
      // and the decision itself records nothing.
      const saved = contentDigest(document.getText())
      const entry = this._agentOperationWrites.get(absolute)
      const agentSave = entry !== undefined &&
        entry.conversationId === conversationId &&
        entry.digest === saved &&
        entry.expiresAt > Date.now()
      if (entry !== undefined && (!agentSave || entry.expiresAt <= Date.now()))
        this._agentOperationWrites.delete(absolute)
      const cause = agentSave ? "agent_operation" : "user"
      reading.note(factFromSourceSave(absolute, conversationId, saved, {}, cause))
    }))
    this._accessStore = new AccessStore(extensionContext.globalState, currentAccessHostKey())
    const gitHome = this.gitProjectHome()
    this._gitConfigSource = createGitConfigSource(gitHome, this.gitPreferences())
    this._managedConfigSource = createCommandConfigSource(gitHome)
    this._managedEngine = new ManagedExecutionEngine({ config: DEFAULT_COMMAND_CONFIG })
    this._gitBaselines = createGitBaselineStore(this._gitConfigSource, { hostKey: currentAccessHostKey() })
    this._gitOwnership = createGitOwnershipStore(this._gitBaselines)
    this._destructiveApprovals = new DestructiveApprovalStore(
      extensionContext.globalState,
      () => {
        try {
          return currentProjectTodoStorage().home
        } catch {
          return ""
        }
      },
      () => this.config.get<boolean>("chatToolsFirstDeletionAutoAllow", true),
      () => this._activeConversationId ?? "extension-session"
    )
    this._gitApprovals = new GitApprovalStore(
      extensionContext.globalState,
      () => {
        try {
          return currentProjectTodoStorage().home
        } catch {
          return ""
        }
      },
      () => this._activeConversationId ?? "chat"
    )
    this._steps = new ToolSteps((steps) => {
      for (const step of steps) {
        if (step.status !== "waiting" || !step.approvalRequestId) continue
        const operationId = this._lifecycle?.contextOperationId ?? this._lifecycle?.operationId
        if (operationId) notifyApprovalRequired(this._operationNotifier, operationId, step.approvalRequestId, this.workspaceRoot() ?? "unknown", this._activeConversationId ?? "unknown")
      }
      const last = steps[steps.length - 1]
      logger.debug(`[ToolSteps] emit count=${steps.length} last=${last ? `${last.id}:${last.status}` : "none"} at=${Date.now()}`)
      bridge.emit(EVENT_NAME.twinnyToolSteps, steps)
    })
    this._promptCompiler = new PromptCompiler({
      enabled: () => isPromptCompilerEnabled(workspace.getConfiguration("twinny")),
      resolve: () => this.roleResolution("Prompt Compiler", promptCompilerProviderSelection(workspace.getConfiguration("twinny")))
    })
    this._feedbackPlanner = new FeedbackPlanner({
      enabled: () => isFeedbackEnabled(workspace.getConfiguration("twinny")),
      resolve: () => this.roleResolution("Feedback", feedbackProviderSelection(workspace.getConfiguration("twinny"))),
      repository: () => this._todoRepository,
      onSnapshot: (snapshot) => this._bridge.emit(TODO_EVENT_NAME.changed, snapshot),
      onFailure: (message) => this._bridge.emit(EVENT_NAME.twinnyNotification, message)
    })
    this._childReviewer = new ChildTodoReviewer({
      resolve: () => this.roleResolution("Feedback", feedbackProviderSelection(workspace.getConfiguration("twinny")))
    })
    this._feedbackGate = new FeedbackGate({
      planner: this._feedbackPlanner,
      busy: () => this._generation.running || this._preparing,
      notify: (message) => this._steps.said("feedback-blocked", message),
      operate: (body) => this.operate(body)
    })

    // Initialize generation and context
    this._generation = new ChatGeneration(bridge, generations)
    this._lifecycle = new OperationLifecycle(
      () => {
        this._lastInferenceProgressSignature = undefined
        this._bridge.emit(EVENT_NAME.twinnyOnLoading, { continuation: 0, operationId: this._lifecycle.operationId })
      },
      (operationId, outcome, reason) => {
        const paused = this._interrupted === operationId
        this._bridge.emit(EVENT_NAME.twinnyStopGeneration, {
          operationId,
          cancelled: outcome === "cancelled" || this._generation.cancelled,
          ...(this._generation.cancellationReason ? { cancellationReason: this._generation.cancellationReason } : {}),
          ...(reason ? { terminalReason: reason } : {}),
          ...(paused ? { paused: true } : {})
        })
        const stepLimit = this._stepLimitOperations.has(operationId)
        notifyOperationTerminal(this._operationNotifier, operationId, outcome, this.workspaceRoot() ?? "unknown", this._activeConversationId ?? "unknown", { paused, stepLimit, reason })
        this._stepLimitOperations.delete(operationId)
      },
      (event, operationId, detail) => {
        logger.debug(`[Operation] ${event} operation=${operationId} conversation=${this._activeConversationId ?? "-"}${detail ? " " + detail : ""}`)
        diagnosticEvent("agent", event, {
          conversationId: this._activeConversationId,
          operationId,
          agentId: this._activeAgent?.summary.id
        }, {
          detail,
          provider: this._activeProviderIdentity(),
          terminalReason: event === "operation.terminal" ? detail ?? "completed" : undefined
        })
      }
    )
    this._context = new ChatContextBuilder(extensionContext, bridge, new TemplateProvider(templateDir), search)
    this._stopSubscription = generations.onDidStop(() => this._steps.cancelWaiting())
    this._editOwnerHeartbeat = setInterval(() => {
      const scope = this.activeTodoScope()
      if (scope) void this._todoRepository?.heartbeatEditOwner(scope, this._editOwnerId, this._activeConversationId)
    }, 30 * 1000)
    try {
      this._reasoningInterruptionSource = createDocumentSource(currentProjectTodoStorage().home)
      void this.refreshReasoningInterruptionConfig()
      this._reasoningInterruptionHeartbeat = setInterval(() => {
        void this.refreshReasoningInterruptionConfig()
      }, 1000)
    } catch {
      this._reasoningInterruptionConfig = { ...DEFAULT_REASONING_INTERRUPTION_CONFIG }
    }

this._bridge.handle(EVENT_NAME.twinnyToolInventory, async () => {
  logger.debug("twinny-tool-inventory requested");
  try {
    // Ensure MCP is ready before accessing its tools
    await this._mcp.ready();
    const root = workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
    let nativeList: ToolInventoryItem[] = [];
    if (root) {
      // Build a minimal extras object that enables all native tools
      const extras: ToolExtras = {
        ...readFileSettings((key, fallback) => this.config.get(key, fallback)),
        workspaceSearch: this._workspaceSearch,
        fingerprintIndex: fingerprintIndexOf(this._workspaceSearch),
        openFiles: () => workspace.textDocuments
          .filter((document) => document.uri.scheme === "file")
          .map((document) => document.uri.fsPath),
        edits: {
          mode: "apply" as const,
          read: async (): Promise<string | undefined> => undefined,
          edit: async () => ({ ok: true, message: "" }),
          editLines: async () => ({ ok: true, message: "" }),
          create: async () => ({ ok: true, message: "" }),
          remove: async () => ({ ok: true, message: "" }),
          move: async () => ({ ok: true, message: "" }),
        },
        editor: {
          diagnostics: async () => [],
          references: async () => [],
          definition: async () => [],
          rename: async () => ({ ok: true, message: "" }),
          context: async () => ({ openFiles: [] }),
        },
      };
      const nativeTools = workspaceTools(root, [], extras);
      nativeList = nativeTools.tools.map((t) => ({
        name: t.name,
        description: t.description,
        server: "native",
        tool: t.name,
      }));
    }
    const activeConversation = this._extensionContext.globalState.get<Conversation>(ACTIVE_CONVERSATION_STORAGE_KEY)
    const inventoryConversationId = activeConversation?.id ?? "__todo-inventory__"
    const todoInventory = this._todoRepository ? todoTools(
      this._todoRepository,
      {
        projectFingerprint: PROJECT_FINGERPRINT,
        conversationId: inventoryConversationId,
        writer: inventoryConversationId
      },
      () => undefined
    ).map((tool) => ({ name: tool.name, description: tool.description, server: "native", tool: tool.name })) : []
      const reader = await this.evidenceAccessFor(this.activeTodoScope())
      if (reader) nativeList = [...nativeList, ...evidenceTools(reader).map((tool) => ({ name: tool.name, description: tool.description, server: "native", tool: tool.name }))];
    nativeList = [...nativeList, ...todoInventory]
    const mcpList = this._mcp.tools.map((t) => ({
      name: t.tool,
      description: t.description,
      server: t.server,
      tool: t.tool,
    }));
    const inventory = [...nativeList, ...mcpList];
    logger.debug(`twinny-tool-inventory: native=${nativeList.length} mcp=${mcpList.length} total=${inventory.length}`);
    return inventory;
  } catch (e) {
    logger.error(`twinny-tool-inventory error: ${e}`);
    throw e;
  }
});
}
  
  
  
  /** Cancelled for this work: the generation was stopped, or this work belongs to an operation already cancelled. */
  public get cancelled(): boolean {
    return this._generation.cancelled || this._lifecycle.contextCancelled
  }
  
  /** Interrupts the open operation as a pause: its reply stays continuable. */
  public abort = () => this.interrupt()

  /**
   * Pauses the open operation. Its work is interrupted and its reply is kept as a paused task
   * that only Continue resumes. Ignored unless `operationId` is the operation running now.
   */
  public pause = (operationId?: string) => {
    const current = this._lifecycle.operationId
    if (!current || (operationId !== undefined && operationId !== current)) return
    this._managedLifecycleState = "paused"
    this.clearManagedWaitRegistrations("stop")
    if (this._activeConversationId) void this._hostDelivery?.lifecycle(this._managedCommandScope(), "paused")
    this.interrupt()
  }

  private interrupt() {
    const operationId = this._lifecycle.operationId
    if (operationId) this._interrupted = operationId
    this._steps.cancelWaiting()
    this._feedbackPlanner.cancel("user")
    this._executionAbort?.abort()
    this._activeExecution?.cancel()
    this._generation.abort()
    // Cancelling ends the open operation at once, even while its work is stalled. With no
    // open operation the webview still gets a terminal, so a stale busy state is cleared.
    if (!this._lifecycle.cancel("user")) this._bridge.emit(EVENT_NAME.twinnyStopGeneration, { cancelled: true })
  }

  /** Stop every chat request, including background titles and draft hints. */
  public abortAll = () => {
    this._managedLifecycleState = "stopped"
    this.clearManagedWaitRegistrations("stop")
    if (this._activeConversationId) void this._hostDelivery?.lifecycle(this._managedCommandScope(), "stopped")
    this.abort()
    this._promptCompiler.cancelAll("host")
    this._suggestion?.abort()
    for (const run of [...this._backgroundRuns]) run.abort()
  }

  /**
   * Run, Always run or Skip, on a command waiting in the tool steps.
   * Always run keeps that exact command, to run unasked from then on.
   * Answering records no contribution: it says what the user permitted, not who wrote the file.
   */
  public answerToolApproval(id: string, run: boolean, always = false, project = false) {
    const step = this._steps.steps.find((s) => s.id === id)
    if (run && step?.name === "git" && typeof step.args?.operation === "string") {
      const kind = step.args.operation
      if (kind === "push" || kind === "commit" || kind === "prepare_commit" || kind === "create_branch" || kind === "switch_branch") {
        const lifetime = project ? "project" : always ? "session" : undefined
        const repository = this._pendingGitApprovalRequest?.absolute
        if (lifetime && repository) void this._gitApprovals.add(kind, repository, lifetime)
      }
    }
    if (run && step?.approval === "change" && step.operation && step.resource) {
      if (always) void this._destructiveApprovals.add(step.operation, step.resource, "session")
      if (project) void this._destructiveApprovals.add(step.operation, step.resource, "project")
    }
    if (run && always && step?.approval === "command" && step.command && !currentTeamPolicy()?.agent?.commands) {
      // An MCP tool is kept by name: its arguments differ from call to call.
      const list = step.mcpTool ? GLOBAL_STORAGE_KEY.alwaysRunMcpTools : GLOBAL_STORAGE_KEY.alwaysRunCommands
      const key = `${EVENT_NAME.twinnyGlobalContext}-${list}`
      const kept = this.context?.globalState.get<string[]>(key) ?? []
      const entry = step.mcpTool ?? normalCommand(step.command)
      if (!kept.includes(entry)) void this.context?.globalState.update(key, [...kept, entry])
    }
    this._steps.answer(id, run)
  }

  /**
   * Whether a call to an MCP tool may go ahead: asked in the steps, unless
   * the user chose Always run for that tool (and the team does not ask for
   * every command).
   */
  private approveMcp(detail: string, tool: McpToolSpec): Promise<boolean> {
    const team = currentTeamPolicy()?.agent?.commands
    const name = `${tool.server}/${tool.tool}`
    const kept = this.context?.globalState.get<string[]>(
      `${EVENT_NAME.twinnyGlobalContext}-${GLOBAL_STORAGE_KEY.alwaysRunMcpTools}`
    )
    if (!team && kept?.includes(name)) return Promise.resolve(true)
    return this._steps.approve(detail, "command", { always: !team, mcpTool: name })
  }

  /** Whether a reply is being written now. */
  public get replying(): boolean {
    return this._generation.running || this._preparing
  }

  /**
   * Stop the reply and keep none of it, nor its steps: the user started a
   * new conversation or opened another one while it was being written, or
   * while its context was still being gathered (then it never starts).
   */
  public discardReply() {
    this._managedLifecycleState = "closed"
    this.clearManagedWaitRegistrations("conversation_closed")
    if (!this.replying) return
    if (this._activeConversationId) void this._hostDelivery?.lifecycle(this._managedCommandScope(), "closed")
    this._steps.discard()
    this._generation.discard()
  }

  /**
   * Where what agent replies changed is kept: the workspace's storage,
   * made on first use.
   */
  private changes() {
    if (!this._changes) {
      const storage = (this.context?.storageUri ?? this.context?.globalStorageUri)?.fsPath ?? os.tmpdir()
      const store = new ChangeStore(path.join(storage, "agent-changes"))
      this._changes = { store, editor: new ReplyChangesEditor(store, openDocumentText) }
    }
    return this._changes
  }

  /** A file a reply changed, beside what it was before. */
  public openChange(id: string, file: string) {
    return this.changes().editor.openDiff(id, file)
  }

  /** Put a reply's changed files (all, or `paths`) back as they were. */
  public undoChanges(id: string, paths?: string[]) {
    return this.changes().editor.undo(id, paths)
  }

  /** Accept a reply's changed files without changing workspace or Git state. */
  public acceptChanges(id: string, paths?: string[]) {
    const answer = this.changes().editor.accept(id, paths)
    if (!answer.error) {
      const record = this.changes().store.load(id)
      if (record) {
        const selected = record.files
          .filter(file => !file.undone && (!paths || paths.includes(file.path)))
          .map(file => path.join(record.root, ...file.path.split("/")))
        void this._safeEditCheckpoints?.release(selected)
      } else if (!paths) {
        void this._safeEditCheckpoints?.release()
      }
    }
    return answer
  }

  /** Refresh serialized historical summaries from their persistent change records. */
  public hydrateConversationChanges(conversation: Conversation | undefined) {
    return conversation ? hydrateConversationChanges(conversation, this.changes().store) : undefined
  }

  /** The stop button on a running command: ends it, and the reply carries on. */
  public stopToolStep(id: string) {
    this._steps.stop(id)
  }

  /** A queued message offered to the agent reply that is working (`text`), or taken back. */
  public steer(id: string, text?: string) {
    this._steering = this._steering.filter((entry) => entry.id !== id)
    if (text?.trim() && this._steerable) this._steering.push({ id, text: text.trim() })
  }

  /** The messages on offer, handed to the model now and shown in the steps where it read them. */
  private async offerManagedHostEvents(operationId: string, step: number, resumedTurn: boolean): Promise<void> {
    if (!this._hostDelivery) return
    const scope = this._managedCommandScope()
    const inputs = await this._hostDelivery.offerAtStepBoundary(scope, operationId, { step, resumedTurn })
    this._hostEventInputs = inputs
      .filter((input) => input.kind === "host_event")
      .map((input) => input.kind === "host_event" ? `[host_event] ${input.eventId}: ${input.event.type === "command.completed" ? `execution ${input.event.executionId} ended as ${input.event.state}` : `output available for execution ${input.event.executionId}`}` : "")
      .filter(Boolean)
    this._pendingHostEventIds = inputs
      .filter((input) => input.kind === "host_event")
      .map((input) => input.kind === "host_event" ? input.eventId : "" as HostEventId)
      .filter(Boolean) as HostEventId[]
  }

  private clearManagedWaitRegistrations(reason: "timeout" | "cancellation" | "stop" | "disposal" | "conversation_closed", executionIds?: readonly ExecutionId[]): void {
    if (this._managedWaitFinalization &&
        (!executionIds || this._managedWaitFinalization.executionIds.some((id) => executionIds.includes(id)))) {
      this._managedWaitFinalization.resolve()
      this._managedWaitFinalization = undefined
    }
    for (const [key, registration] of this._managedWaitRegistrations) {
      if (executionIds && !registration.executionIds.some((id) => executionIds.includes(id))) continue
      logger.debug(`[ManagedWait] removed wait registration reason=${reason} operation=${registration.operationId} executions=${registration.executionIds.join(",")}`)
      this._managedWaitRegistrations.delete(key)
    }
  }

  private async resumeManagedWaits(executionId: ExecutionId, scope: ManagedCommandScope): Promise<void> {
    for (const [key, registration] of this._managedWaitRegistrations) {
      if (registration.scope.projectId !== scope.projectId ||
          registration.scope.conversationId !== scope.conversationId ||
          !registration.executionIds.includes(executionId)) continue
      if (this._managedLifecycleState !== "active") continue
      if (registration.authorization.scope.conversationId !== this._activeConversationId) continue
      this._managedWaitRegistrations.delete(key)
      if (this._managedWaitFinalization?.executionIds.some((id) => registration.executionIds.includes(id))) {
        this._managedWaitFinalization.resolve()
        this._managedWaitFinalization = undefined
      }
      await this.offerManagedHostEvents(registration.operationId, 1, false)
      logger.debug(`[ManagedWait] resumed authorized wait operation=${registration.operationId} execution=${executionId}`)
    }
  }

  private async managedRequestContext(): Promise<string | undefined> {
    await this.offerManagedHostEvents(this._lifecycle.operationId ?? `op-${Date.now()}`, 1, false)
    const host = this._hostEventInputs
    this._hostEventInputs = []
    const plan = await this.planRequestContext()
    let planUpdate: string | undefined
    const normalizedPlan = plan?.trim()
    if (normalizedPlan && normalizedPlan !== this._lastDeliveredPlanContext) {
      planUpdate = `[current_plan]\nAuthoritative current plan (newer state supersedes earlier plan messages):\n${normalizedPlan}`
      this._lastDeliveredPlanContext = normalizedPlan
    } else if (!normalizedPlan && this._lastDeliveredPlanContext !== undefined) {
      planUpdate = "[current_plan]\nAuthoritative current plan: no active plan state."
      this._lastDeliveredPlanContext = undefined
    }
    return [planUpdate, ...host.map((entry) => `[managed_host_event]\n${entry}`)]
      .filter((entry): entry is string => !!entry?.trim())
      .join("\n\n") || undefined
  }

  private async waitForManagedEvidence(executionIds: readonly ExecutionId[]): Promise<void> {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const records = await Promise.all(executionIds.map((executionId) => this._managedEvidence()?.retrieve(executionId)))
      const evidenceReady = records.every((record) => !!record?.observationId && !!record.status && record.status !== "accepted" && record.status !== "queued" && record.status !== "starting" && record.status !== "running")
      const envelopes = this._hostDelivery ? await this._hostDelivery.replay(this._managedCommandScope()) : []
      const deliveryReady = executionIds.every((executionId) => envelopes.some((envelope) => envelope.event.executionId === executionId))
      if (evidenceReady && deliveryReady) return
      if (evidenceReady && !deliveryReady && this._hostDelivery && this._managedEngine) {
        for (let index = 0; index < executionIds.length; index++) {
          const executionId = executionIds[index]
          const record = await this._managedEngine.status(executionId)
          const evidenceRecord = records[index]
          if (!evidenceRecord) continue
          try {
            await this._hostDelivery.notify({
              executionId,
              sessionId: record.sessionId,
              scope: record.scope,
              type: record.state as never,
              sequence: Number.MAX_SAFE_INTEGER,
              at: new Date().toISOString(),
              exitCode: record.exitCode,
              signal: record.signal,
              terminationReason: record.terminationReason
            }, evidenceRecord)
          } catch (error) {
            logger.error(`Managed wait completion delivery failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  private async markManagedHostEventsDelivered(operationId: string): Promise<void> {
    if (!this._hostDelivery || this._pendingHostEventIds.length === 0) return
    await this._hostDelivery.markDelivered(this._managedCommandScope(), this._pendingHostEventIds, operationId)
  }

  private async acknowledgeManagedHostEvents(): Promise<void> {
    if (!this._hostDelivery || this._pendingHostEventIds.length === 0) return
    await this._hostDelivery.acknowledge(this._managedCommandScope(), this._pendingHostEventIds)
    this._pendingHostEventIds = []
  }

  private takeSteering(): string[] {
    const taken = this._steering
    this._steering = []
    for (const { id, text } of taken) {
      this._steps.said(id, text)
      logger.info(`Chat tools · the user's message reached the model mid-reply (${formatCount(text.length)} chars)`)
    }
    const host = this._hostEventInputs
    this._hostEventInputs = []
    return [...taken.map(({ text }) => text), ...host]
  }

  public dispose() {
    this._managedLifecycleState = "closed"
    this.clearManagedWaitRegistrations("disposal")
    this.abortAll()
    this._managedEngineWaitSubscription?.()
    if (this._editOwnerHeartbeat) clearInterval(this._editOwnerHeartbeat)
    if (this._reasoningInterruptionHeartbeat) clearInterval(this._reasoningInterruptionHeartbeat)
    super.dispose()
    this._stopSubscription.dispose()
    this._steps.cancelWaiting()
    this._lifetime.abort()
    this._mcp.dispose()
    this._generation.dispose()
    for (const subscription of this._sourceEventSubscriptions) subscription.dispose()
  }

  private async refreshReasoningInterruptionConfig(): Promise<void> {
    if (!this._reasoningInterruptionSource) return
    const reading = await this._reasoningInterruptionSource.effective()
    const parsed = parseReasoningInterruptionConfig(reading)
    this._reasoningInterruptionConfig = parsed.config
    const problem = parsed.problem ? `${parsed.problem.path}: ${parsed.problem.reason}` : undefined
    if (problem && problem !== this._lastReasoningInterruptionProblem) {
      logger.warn(`[Reasoning interruption] ${problem}; feature will use ${parsed.config.uninterruptedSeconds === 0 ? "the disabled default" : "the safest available value"}`)
    } else if (!problem && this._lastReasoningInterruptionProblem) {
      logger.info("[Reasoning interruption] project config is valid again")
    }
    this._lastReasoningInterruptionProblem = problem
  }

  private recordReasoningInterruptionMetrics(metrics: ReasoningInterruptionMetrics): void {
    logger.info(
      `[Cooperative interruption] dispatched=${metrics.dispatched} cancelled=${metrics.cancelled}` +
      ` reasoning=${metrics.reasoningDurationMs}ms boundaryWait=${metrics.naturalBoundaryWaitMs}ms` +
      ` promptBefore=${metrics.promptTokensBefore}` +
      ` promptAfter=${metrics.promptTokensAfter ?? "unknown"}` +
      ` cachedBefore=${metrics.cachedPromptTokensBefore}` +
      ` cachedAfter=${metrics.cachedPromptTokensAfter ?? "unknown"}` +
      ` newBefore=${metrics.newlyProcessedPromptTokensBefore}` +
      ` newAfter=${metrics.newlyProcessedPromptTokensAfter ?? "unknown"}` +
      ` prefillAdditional=${metrics.additionalPrefillMs ?? "unknown"}ms` +
      ` resumed=${metrics.reasoningResumesCoherently === undefined ? "unknown" : metrics.reasoningResumesCoherently}` +
      ` commentary=${metrics.commentaryProduced}`
    )
    diagnosticEvent("thinking", "cooperative_reasoning_interruption.metrics", {
      operationId: this._lifecycle.operationId,
      conversationId: this._activeConversationId
    }, {
      reasoningDurationMs: metrics.reasoningDurationMs,
      naturalBoundaryWaitMs: metrics.naturalBoundaryWaitMs,
      promptTokensBefore: metrics.promptTokensBefore,
      promptTokensAfter: metrics.promptTokensAfter,
      cachedPromptTokensBefore: metrics.cachedPromptTokensBefore,
      cachedPromptTokensAfter: metrics.cachedPromptTokensAfter,
      newlyProcessedPromptTokensBefore: metrics.newlyProcessedPromptTokensBefore,
      newlyProcessedPromptTokensAfter: metrics.newlyProcessedPromptTokensAfter,
      additionalPrefillMs: metrics.additionalPrefillMs,
      reasoningResumesCoherently: metrics.reasoningResumesCoherently,
      commentaryProduced: metrics.commentaryProduced,
      dispatched: metrics.dispatched,
      cancelled: metrics.cancelled
    })
  }

  public resetConversation() {
    this._conversation = []
    this._managedLifecycleState = "idle"
    this.clearManagedWaitRegistrations("conversation_closed")
    this._feedbackPlanner.cancel("conversation-changed")
    this._feedbackGate.clear()
  }

  /**
   * Feedback plans TODOs from every ordinary user message, compiled or not,
   * on its own provider and alongside the reply. Planning reads the execution
   * prompt, the text the agent acts on. A continuation keeps the plan it
   * resumes instead, see keepsTaskPlan.
   */
  private startFeedbackPlanning(messages: ChatCompletionMessage[]): Promise<FeedbackPlanOutcome> | undefined {
    const scope = this.activeTodoScope()
    // A continuation plans the request it carries on from, so Continue does not replace the plan with its own wording.
    const text = this.requestText(messages)
    if (!scope || !text) {
      logger.debug(`[Feedback] planning not started: ${scope ? "the latest message has no text" : "this conversation has no TODO scope"}`)
      return undefined
    }
    return this._feedbackPlanner.start(scope, text)
  }

  /**
   * Whether the message resumes the task it follows. The Continue button says so
   * explicitly, when a reply exists to resume. Typed "continue" counts only after
   * a resumable reply; in a new chat it is an ordinary request.
   */
  private isContinuation(messages: ChatCompletionMessage[], continuation?: ChatContinuation): boolean {
    if (messages.at(-1)?.role !== USER) return false
    // Host notices, such as a pause reason, can follow a reply, so the reply is the nearest one that carries meta.
    let reply: ChatCompletionMessage | undefined
    for (let index = messages.length - 2; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role === USER) break
      if (message.role === ASSISTANT && message.meta) {
        reply = message
        break
      }
    }
    if (!reply) return false
    if (continuation?.kind === "continue") return true
    const latest = messages[messages.length - 1]
    return isContinuationText(this.userMessageText(latest) ?? "") && isResumableReply(reply)
  }

  /**
   * Whether a continuation keeps the scope's existing TODO plan instead of planning again. A held turn still plans,
   * so the gate can release it; Continue must not bypass that.
   */
  private async keepsTaskPlan(conversationId?: string): Promise<boolean> {
    const scope = this.activeTodoScope()
    if (!scope || this._feedbackGate.isHolding(conversationId ?? "")) return false
    return this._feedbackPlanner.hasTaskPlan(scope)
  }

  /** The text of the latest user message, as the user typed it. */
  private latestUserText(messages: ChatCompletionMessage[]): string | undefined {
    const latest = messages.at(-1)
    if (latest?.role !== USER) return undefined
    return this.userMessageText(latest)
  }

  /** The request the latest message is about: a continuation is about the request it carries on from. */
  private requestText(messages: ChatCompletionMessage[]): string | undefined {
    if (messages.at(-1)?.role !== USER) return undefined
    const texts = messages.filter((message) => message.role === USER).map((message) => this.userMessageText(message) ?? "")
    return requestBehindContinuation(texts) || undefined
  }

  private userMessageText(message: ChatCompletionMessage): string | undefined {
    const source = typeof message.prompt === "string" && message.prompt.trim() ? message.prompt : message.content
    const text = (typeof source === "string" ? source : normalizeText(source))
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .trim()
    return text || undefined
  }

  /** The tools registered for the reply in progress. Every reply records its own set; guidance names a tool only when it is on this reply's list (Rule 6). */
  private readonly _registeredTools = new RegisteredToolInventory()
  /** Options for the native TODO tools and evidence access. */
  private todoToolOptions(): TodoToolOptions {
    return {
      isUserAuthorized: () => this._userRequestsTodo,
      readCurrentSource: this.currentSourceReader(),
      executionId: this._activeExecution?.executionId,
      registeredTools: () => this._registeredTools.tools
    }
  }

  /**
   * The provider a role runs on: the one its setting names (by ID or
   * label), else the active Feedback provider chosen in the providers
   * panel. A named provider that cannot be found is an error, never a
   * silent switch to another one.
   */
  private async roleProvider(role: "Feedback" | "Prompt Compiler", selection: RoleSelection): Promise<{ provider?: TwinnyProvider; error?: string }> {
    let provider: TwinnyProvider | undefined
    if (selection.provider) {
      const providers = Object.values(await new ProviderStore(this._extensionContext).getProviders())
      provider = resolveProviderEndpoint(findProviderBySelection(providers, selection.provider))
      if (!provider) return { error: `${role} provider "${selection.provider}" is not configured. Choose an existing provider ID or label, or clear the setting.` }
    } else {
      provider = this.getIntentProvider()
      if (!provider) return { error: `${role} has no provider. Set the ${role === "Feedback" ? "provider" : "twinny.promptCompiler.provider"} setting.` }
    }
    return { provider: selection.model ? { ...provider, modelName: selection.model } : provider }
  }

  private async roleResolution(role: "Feedback" | "Prompt Compiler", selection: RoleSelection): Promise<RoleResolution> {
    const { provider, error } = await this.roleProvider(role, selection)
    if (!provider) return { ok: false, error: error ?? `${role} has no provider.` }
    return {
      ok: true,
      endpoint: {
        provider: provider.provider,
        model: provider.modelName,
        label: provider.label,
        infer: async ({ system, user, json }, { signal, trace }) => {
          const messages = [
            ...(system ? [{ role: SYSTEM, content: system }] : []),
            { role: USER, content: user }
          ] as ChatCompletionMessage[]
          const send = async (responseFormat: boolean): Promise<RoleReply> => {
            const reply = await readReply(resolveInferenceProvider(provider).chat({
              model: provider.modelName,
              messages,
              reasoningEffort: await this.reasoningEffortFor(provider),
              ...(responseFormat ? { responseFormat: "json" as const } : {})
            }, { signal, trace }))
            return { text: reply.content, reasoningChars: reply.reasoningChars, finishReason: reply.finishReason }
          }
          try {
            return json
              ? await structuredReply(`${provider.provider}|${provider.modelName}|${provider.label}`, send, signal)
              : await send(false)
          } catch (failure) {
            if (isCancelled(failure)) throw failure
            throw new Error(`${role} (${provider.label}): ${describeProviderError(failure, provider)}`)
          }
        }
      }
    }
  }

  /**
   * Rewrites a composer draft on explicit request (Ctrl/Cmd+Click Send).
   * Returns text for the composer only: nothing is sent, and TODOs and
   * feedback are untouched.
   */
  public async compilePrompt(request: PromptCompileRequest): Promise<PromptCompileResult> {
    const settings = workspace.getConfiguration("twinny")
    const limit = promptCompilerMaxTurns(settings, 3)
    const history = request.history ?? []
    const historySummary = summarizeIntentHistory(history, limit)
    logger.debug(`[PromptCompiler] requestId=${request.requestId} historyPairs=${historySummary.pairs.length} maxTurns=${limit} draftChars=${request.prompt.trim().length}`)
    let instructions: { mode: string; source?: string; hash: string } = { mode: "default", hash: "" }
    return this._promptCompiler.compile({
      requestId: request.requestId,
      prompt: request.prompt,
      history: previousPromptHistory(history, limit)
    }, {
      systemPrompt: async () => {
        const resolved = await this._promptInstructions.resolve("intent")
        instructions = { mode: resolved.mode, source: resolved.source, hash: resolved.hash }
        logger.debug("[Prompt] prompt-compiler mode=" + resolved.mode + " order=" + [resolved.content.trim() ? "compiler-base" : "", "compiler-input", "compiler-protocol"].filter(Boolean).join(","))
        return [resolved.content.trim(), PROMPT_COMPILER_PROTOCOL].filter(Boolean).join("\n\n")
      },
      trace: isPromptCompilerTraceEnabled(settings)
        ? async (record) => { await writePromptCompilerTrace(this.context, { ...record, history, maxTurns: limit, instructions }) }
        : undefined
    })
  }

  public cancelPromptCompile(requestId: string) {
    this._promptCompiler.cancel(requestId, "user")
  }

  public async previewPromptInstructions(agentSelection: AgentSelection = "off") {
    const [chatSnapshot, intent] = await Promise.all([this._context.systemPromptSnapshot(), this._promptInstructions.resolve("intent")])
    const chat = chatSnapshot.instructions
    const chatBase = chatSnapshot.prompt
    let agent: LoadedAgent | undefined
    if (agentSelection !== "off" && agentSelection !== "default") {
      agent = await this._agents.load(agentSelection)
    }
    const enabled = agentSelection !== "off"
    const workspaceContext = enabled ? await this.agentWorkspaceContext(this.toolsView()) : ""
    const chatEffective = enabled
      ? composeAgentPrompt(chatBase, agent?.profile.instructions ?? "", workspaceContext)
      : chatBase
    return {
      chat,
      intent,
      chatEffective,
      intentEffective: [intent.content.trim(), PROMPT_COMPILER_PROTOCOL].filter(Boolean).join("\n\n"),
      agentId: agent?.summary.id ?? (agentSelection === "default" ? "default" : undefined),
      agentWarning: agentSelection !== "off" && agentSelection !== "default" && !agent
        ? "The selected agent profile " + agentSelection + " is unavailable."
        : undefined,
      chatRuntimeContext: workspaceContext || "Request-specific workspace, editor, and attachment context is assembled at send time and is not included in this preview.",
      toolGuidance: "Provider tool declarations and Twinny's approval, authorization, workspace-boundary, and credential-protection policies are applied at request time; they are not user-editable Markdown."
    }
  }

  /** A message typed in the chat, with whatever the user attached. */
  public async completion(
    messages: ChatCompletionMessage[],
    mentions?: MentionType[],
    requestedSelection?: AgentSelection,
    conversationId?: string,
    continuation?: ChatContinuation
  ): Promise<string | undefined> {
    if (this._activeConversationId !== conversationId) this._lastDeliveredPlanContext = undefined
    this._activeConversationId = conversationId
    if (!conversationId) this._lastDeliveredPlanContext = undefined
    this._managedLifecycleState = conversationId ? "active" : "idle"
    if (conversationId) void this._hostDelivery?.lifecycle(this._managedCommandScope(), "active")
    if (conversationId) await this.offerManagedHostEvents(this._lifecycle.operationId ?? `op-${Date.now()}`, 0, true)
    this._evidencePreflight = undefined
    this._evidencePreflightCheck = undefined
    /* Stage 2's hook, called by the chat at conversation start: the baseline this session reads against, captured once from what the repository holds. A failure here is reported, not guessed around. */
    await this.captureGitBaseline(conversationId)
    const provider = await this.startForConversation(conversationId)
    const executionId = `execution-${randomUUID()}`
    const initialRequestId = `request-${randomUUID()}`
    const initialRequestText = messages.map((message) => message.prompt ?? message.content).filter((entry): entry is string => typeof entry === "string").join("\n\n")
    const initialRequestSha256 = createHash("sha256").update(initialRequestText).digest("hex")
    diagnosticEvent("agent", "agent.execution.started", {
      conversationId,
      operationId: this._lifecycle.operationId,
      requestId: initialRequestId,
      executionId,
      agentId: requestedSelection
    }, {
      provider: provider?.provider,
      model: provider?.modelName,
      initialUserRequestSha256: initialRequestSha256,
      ...(diagnosticCategoryEnabled("prompts") ? { initialUserRequest: initialRequestText } : {}),
      continuation: continuation ?? null
    })
    // Run even without a provider, so the webview receives a terminal and the user sees why nothing ran.
    return this.operate(async () => {
      if (!provider) {
        logger.warn(`[Chat] message not started: no chat provider conversation=${conversationId ?? "-"}`)
        this._bridge.emit(EVENT_NAME.twinnyNotification, "No chat provider is configured. Choose one in Twinny settings, then send again.")
        return undefined
      }
      return this.completionReply(provider, messages, mentions, requestedSelection, conversationId, continuation)
    })
  }

  private async completionReply(
    provider: TwinnyProvider,
    messages: ChatCompletionMessage[],
    mentions?: MentionType[],
    requestedSelection?: AgentSelection,
    conversationId?: string,
    continuation?: ChatContinuation
  ): Promise<string | undefined> {
    this._editRecoveryNotes = await this.reconcileEditOperations()
    // Gathering context can take a while (a workspace search, the team's
    // policy); a conversation left meanwhile stops this reply too.
    this._preparing = true
    let view: WorkspaceView | undefined
    try {
      this._requestAgentSelection = await this.currentAgentSelection(requestedSelection)
      this._activeAgent = undefined
      this._activeMcpTools = []
      this._missingMcpCapabilities = []
      this._agentToolDiagnostic = undefined
      if (this._requestAgentSelection !== "off" && this._requestAgentSelection !== "default") {
        try {
          this._activeAgent = await this._agents.load(this._requestAgentSelection)
          if (this._activeAgent) {
            const hash = createHash("sha256").update(JSON.stringify({ frontmatter: this._activeAgent.profile.frontmatter, instructions: this._activeAgent.profile.instructions })).digest("hex")
            logger.debug(`[Agent] profile id=${this._activeAgent.summary.id} path=${this._activeAgent.summary.path} sha256=${hash}`)
          }
        } catch (error) {
          logger.warn(`Agent '${this._requestAgentSelection}' could not be loaded: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (!this._activeAgent) {
          await this.setAgentSelection("off")
          this._requestAgentSelection = "off"
          this._bridge.emit(EVENT_NAME.twinnyNotification, "The selected agent is missing, disabled, or invalid. Agent selection was reset to Agent off.")
        }
      }
      // Asked on the developer's own selection, so team policy is current before tools are exposed.
      if (this._requestAgentSelection !== "off") await this.freshTeamPolicy()
      view = this.toolsView()
      const team = currentTeamPolicy()?.agent
      if (view && mcpAllowed(team)) {
        const profile = this._activeAgent?.profile
        const toolMcpNames = profile?.tools?.flatMap((tool) => {
          const separator = tool.indexOf("/")
          const namespace = separator > 0 ? tool.slice(0, separator).toLowerCase() : ""
          return separator > 0 && !["twinny", "vscode", "workspace", "builtin"].includes(namespace)
            ? [tool.slice(0, separator)]
            : []
        }) ?? []
        const explicitNames = [...new Set([...(profile?.mcpServers ?? []), ...toolMcpNames])]
        const hasToolRestriction = profile?.tools !== undefined
        const includesWildcard = profile?.tools?.includes("*") ?? false
        const serverNames = profile && (profile.mcpServers.length > 0 || (hasToolRestriction && !includesWildcard)) ? explicitNames : undefined
        const serverSettings = this.config.get<Record<string, unknown>>("chatToolsMcpServers", {}) ?? {}
        if (serverNames) {
          for (const name of serverNames) {
            const configured = serverSettings[name]
            if (!configured) this._missingMcpCapabilities.push(`${name} (not configured)`)
            else if (typeof configured === "object" && configured !== null && Reflect.get(configured, "enabled") === false) {
              this._missingMcpCapabilities.push(`${name} (disabled)`)
            }
          }
        }
        await this._mcp.ready(serverNames)
        const availableMcpTools = this._mcp.toolsFor(serverNames)
        if (serverNames) {
          for (const name of serverNames) {
            const configured = serverSettings[name]
            if (configured && typeof configured === "object" && Reflect.get(configured, "enabled") !== false && !availableMcpTools.some((tool) => tool.server === name)) {
              this._missingMcpCapabilities.push(`${name} (unavailable or exposes no tools)`)
            }
          }
        }
        this._activeMcpTools = availableMcpTools
      } else if (this._activeAgent) {
        const referenced = new Set([
          ...this._activeAgent.profile.mcpServers,
          ...(this._activeAgent.profile.tools ?? []).flatMap((tool) => {
            const separator = tool.indexOf("/")
            const namespace = separator > 0 ? tool.slice(0, separator).toLowerCase() : ""
            return separator > 0 && !["twinny", "vscode", "workspace", "builtin"].includes(namespace)
              ? [tool.slice(0, separator)]
              : []
          })
        ])
        this._missingMcpCapabilities = [...referenced].map((name) => `${name} (blocked by team policy or no workspace tools are available)`)
      }
      if (this._missingMcpCapabilities.length) {
        this._bridge.emit(EVENT_NAME.twinnyNotification, `Agent MCP capabilities unavailable: ${this._missingMcpCapabilities.join(", ")}`)
      }
      // Mycroft starts only after Feedback has produced an authoritative plan
      // (or Feedback is off). The gate holds the turn on any other outcome.
      this._userRequestsTodo = userRequestsTodoCreation(this.requestText(messages) ?? "")
      const feedbackOn = isFeedbackEnabled(workspace.getConfiguration("twinny"))
      if (!feedbackOn) logger.debug("[Feedback] planning not started: Feedback is off")
      const continuing = this.isContinuation(messages, continuation)
      // A continuation resumes the task's open TODO plan; it is not planned again, so its goal and TODO IDs stay.
      const keepPlan = feedbackOn && continuing && await this.keepsTaskPlan(conversationId)
      if (keepPlan) logger.debug(`[Feedback] continuation keeps the existing TODO plan; planning not started conversation=${conversationId ?? "-"}`)
      if (continuing) {
        const transcriptMessages = messages.reduce((count, message) => count + (message.toolTranscript?.length ?? 0), 0)
        logger.debug(`[Continue] resumes the same task conversation=${conversationId ?? "-"} messages=${messages.length} retainedToolMessages=${transcriptMessages} plan=${keepPlan ? "kept" : feedbackOn ? "planned-from-request" : "feedback-off"}`)
      }
      const planning = feedbackOn && !keepPlan ? this.startFeedbackPlanning(messages) : undefined
      const dispatch = async (): Promise<string | undefined> => {
        // A turn whose operation was cancelled while it waited for planning must not start.
        if (this._lifecycle.contextCancelled) return undefined
        this._replyText = this.requestText(messages) ?? ""
        this._evidencePreflight = await this.runEvidencePreflight(this.requestText(messages) ?? "")
        this._preparing = true
        try {
          this._conversation = await buildChatTurn(messages, {
            systemPrompt: async () => {
              const snapshot = await this._context.systemPromptSnapshot()
              const base = snapshot.prompt
              const baseLayers = [snapshot.hasTeamPolicy ? "team-policy" : "", snapshot.instructions.content.trim() ? "chat-base" : ""].filter(Boolean)
              const agentId = this._activeAgent?.summary.id ?? this._requestAgentSelection
              // The active task is not part of this turn-start prompt: every request
              // of the turn adds it through planRequestContext, so a revision made
              // during the reply reaches the next request.
              if (this._requestAgentSelection === "off") {
                logger.debug("[Prompt] chat mode=" + snapshot.instructions.mode + " agent=off order=" + [...baseLayers, "runtime-user-context", ...(view ? ["provider-tool-definitions"] : [])].join(","))
                return base
              }
              const context = await this.agentWorkspaceContext(view)
              const layers = [...baseLayers]
              if (this._activeAgent?.profile.instructions.trim()) layers.push("agent-profile")
              if (context.trim()) layers.push("workspace-context")
              if (this._missingMcpCapabilities.length) layers.push("mcp-capability-notes")
              layers.push("runtime-user-context")
              if (view) layers.push("provider-tool-definitions")
              logger.debug("[Prompt] chat mode=" + snapshot.instructions.mode + " agent=" + agentId + " order=" + layers.join(","))
              return composeAgentPrompt(base, this._activeAgent?.profile.instructions ?? "", context, [...this._missingMcpCapabilities, ...(this._agentToolDiagnostic ? [this._agentToolDiagnostic] : [])])
            },
            additionalContext: async (question, sources, history) => {
              const context = await this._context.additionalContext(question, sources, mentions, history)
              // With tools, where the user is in the editor comes with the
              // question, so "this function" needs no tool call to place.
              const hint = view ? editorHint(view) : ""
              return hint ? `${hint}\n\n${context}` : context
            }
          }, { continuing })
        } finally {
          this._preparing = false
        }
        if (this._lifecycle.contextCancelled) return undefined
        logger.debug(`[Operation] inference dispatched operation=${this._lifecycle.operationId ?? "-"} conversation=${conversationId ?? "-"}`)
        return this.run(provider, "", view)
      }
      return await this._feedbackGate.admit(conversationId ?? "", planning, dispatch)
    } finally {
      this._preparing = false
    }
  }

  /** A code action (explain, refactor…) run over the editor selection. */
  public async templateCompletion(template: string, context?: string) {
    const provider = this.start()
    if (!provider) return ""
    return this.operateText(async () => {
      this._conversation = await this.buildTemplateConversation(template, context)
      return this.run(provider)
    })
  }

  /**
   * A question raised by a command rather than typed: shown in the chat as
   * if the user had sent `display`, answered from `prompt` with `attached`
   * code, and kept in the conversation so follow-ups work.
   */
  public async ask(
    display: string,
    prompt: string,
    attached: ContextEntry[] = []
  ): Promise<string> {
    const provider = this.start()
    if (!provider) return ""
    return this.operateText(async () => {
      const code = formatContextEntries(attached)
      const content = (code ? `${prompt}\n\nAttached code:\n\n${code}` : prompt).trim()
      this._bridge.emit(EVENT_NAME.twinnySetTab, WEBUI_TABS.chat)
      this._bridge.emit(EVENT_NAME.twinnyAddMessage, {
        role: USER,
        content: display,
        prompt: content
      })
      if (!this._conversation.length) {
        this._conversation = [
          { role: SYSTEM, content: await this._context.systemPrompt() }
        ]
      }
      this._conversation = [
        ...this._conversation,
        { role: USER, content }
      ]
      return this.run(provider)
    })
  }

  /**
   * Stream a reply to exactly these messages, skipping the chat's own prompt
   * building (system prompt, editor selection, workspace context). The reply
   * is shown in the chat as it arrives and returned when complete.
   */
  public async streamMessages(
    messages: ChatCompletionMessage[],
    prefix = ""
  ): Promise<string> {
    const provider = this.start()
    if (!provider) return ""
    return this.operateText(() => {
      this._conversation = messages
      return this.run(provider, prefix)
    })
  }

  /** One-shot, no UI: used for conversation titles and commit messages. */
  public async generateSimpleCompletion(
    prompt: string
  ): Promise<string | undefined> {
    const provider = this.getProvider()
    if (!provider) {
      logger.error("No chat provider configured.")
      return undefined
    }
    const run = this._generations.start("completion")
    this._backgroundRuns.add(run)
    try {
      const content = await readText(
        resolveInferenceProvider(provider).chat(
          {
            model: provider.modelName,
            messages: [{ role: USER, content: prompt }],
            reasoningEffort: await this.reasoningEffortFor(provider)
          },
          { signal: run.signal }
        )
      )
      return stripThinking(content) || undefined
    } catch (error) {
      if (!isCancelled(error)) {
        logger.error(
          `Simple completion failed: ${describeProviderError(error, provider)}`
        )
      }
      return undefined
    } finally {
      run.finish()
      this._backgroundRuns.delete(run)
    }
  }

  /**
   * The rest of the message the user is typing, as the model guesses it
   * from the last few turns, for the composer's grey text. A newer call
   * cancels the one before; any failure is just no guess.
   */
  public async suggestDraft(draft: string, recent: ComposerTurn[]): Promise<string> {
    this._suggestion?.abort()
    const provider = this.getProvider()
    if (!provider || !draft.trim()) return ""
    const run = this._generations.start("completion")
    this._backgroundRuns.add(run)
    this._suggestion = run

    try {
      const reply = await readText(
        resolveInferenceProvider(provider).chat(
          {
            model: provider.modelName,
            messages: composerSuggestionMessages(draft, recent),
            maxTokens: SUGGESTION_MAX_TOKENS,
            temperature: 0,
            think: false,
            reasoningEffort: await this.reasoningEffortFor(provider)
          },
          { signal: run.signal }
        )
      )
      if (run.signal.aborted) return ""
      return cleanModelSuggestion(draft, stripThinking(reply))
    } catch (error) {
      if (!isCancelled(error)) {
        logger.debug(`Composer suggestion failed: ${describeProviderError(error, provider)}`)
      }
      return ""
    } finally {
      run.finish()
      this._backgroundRuns.delete(run)
      if (this._suggestion === run) this._suggestion = undefined
    }
  }

  /* ------------------------------------------------------------------------ */
  /*  Internals                                                                */
  /* ------------------------------------------------------------------------ */

  /**
   * Re-reads the team's policy (at most once a minute, by the provider
   * manager), so an admin's change to the agent rules holds from the next
   * agent reply rather than the next VS Code start. A slow gateway is not
   * waited on for long: what was agreed holds meanwhile.
   */
  public refreshTeamPolicy?: () => Promise<void>

  private async freshTeamPolicy() {
    if (!this.refreshTeamPolicy || !currentTeamState()) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      this.refreshTeamPolicy().catch(() => undefined),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, POLICY_REFRESH_WAIT_MS)))
    ])
    clearTimeout(timer)
  }

  /** The task this reply belongs to, once the user has paused or stopped its operation. */
  private replyTask(): ReplyTask | undefined {
    const operationId = this._lifecycle.contextOperationId
    if (!operationId || this._interrupted !== operationId) return undefined
    return { operationId, state: "paused" }
  }

  private async startForConversation(conversationId?: string): Promise<TwinnyProvider | undefined> {
    const base = this.start()
    if (!base || base.provider !== API_PROVIDERS.Copilot || base.copilotAutoLowestCost !== true) {
      return base
    }
    if (!conversationId) return base

    const bound = this._conversationModelSelections.get(conversationId)
    if (bound?.providerId === base.id) {
      return { ...base, modelName: bound.modelName }
    }

    const active = this._extensionContext.globalState.get<Conversation>(ACTIVE_CONVERSATION_STORAGE_KEY)
    if (
      active?.id === conversationId &&
      active.modelSelectionMode === "automatic" &&
      active.providerId === base.id &&
      active.modelName
    ) {
      this._conversationModelSelections.set(conversationId, {
        providerId: base.id,
        modelName: active.modelName
      })
      return { ...base, modelName: active.modelName }
    }

    try {
      const listed = await resolveInferenceProvider(base).models()
      const selected = selectLowestCopilotModel(
        listed.map((model) => ({
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          promptContextWindow: model.promptContextWindow,
          totalContextWindow: model.totalContextWindow,
          capabilities: model.capabilities,
          billing: model.billing
        })),
        65536
      )
      if (!selected) {
        throw new Error("No Copilot model has a known comparable cost and at least 65,536 usable prompt tokens.")
      }
      this._conversationModelSelections.set(conversationId, {
        providerId: base.id,
        modelName: selected.id
      })
      const savedActive = this._extensionContext.globalState.get<Conversation>(ACTIVE_CONVERSATION_STORAGE_KEY)
      if (savedActive?.id === conversationId) {
        const updated = {
          ...savedActive,
          providerId: base.id,
          modelName: selected.id,
          modelSelectionMode: "automatic"
        } as Conversation
        await this._extensionContext.globalState.update(ACTIVE_CONVERSATION_STORAGE_KEY, updated)
        this._bridge.emit(CONVERSATION_EVENT_NAME.setActiveConversation, updated)
      }
      diagnosticEvent("transport", "copilot.sdk.auto_model.selected", {
        provider: base.provider,
        model: selected.id,
        operationId: this._lifecycle.operationId,
        conversationId
      }, {
        minimumContextTokens: 65536,
        pricingRefreshed: true,
        manualPreferencePreserved: base.modelName
      })
      this._bridge.emit(EVENT_NAME.twinnyNotification, `Copilot selected ${selected.name || selected.id} for this chat session.`)
      return { ...base, modelName: selected.id }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn(`[Copilot] automatic lowest-cost model refresh failed conversation=${conversationId}: ${message}`)
      diagnosticEvent("transport", "copilot.sdk.auto_model.refresh_failed", {
        provider: base.provider,
        model: base.modelName,
        operationId: this._lifecycle.operationId,
        conversationId
      }, { message, manualPreferencePreserved: base.modelName })
      this._bridge.emit(
        EVENT_NAME.twinnyNotification,
        `Could not refresh Copilot pricing. Using your saved manual model ${base.modelName || "preference"}; retry or select a model manually.`
      )
      return base
    }
  }

  /** Common preamble: clear the stop flag, tell the webview the language. */
  private start(): TwinnyProvider | undefined {
    // A new stop flag must not undo a stop of an operation still finishing.
    if (!this._lifecycle.active) this._generation.reset()
    this._bridge.emit(EVENT_NAME.twinnySendLanguage, getLanguage())
    return this.getProvider()
  }

  /**
   * Runs one whole operation: Feedback planning, every model turn and automatic
   * continuation, and reviews. The webview keeps Stop until the operation's
   * terminal `twinnyStopGeneration` is emitted.
   */
  private operate<T>(body: () => Promise<T>): Promise<T | undefined> {
    return this._lifecycle.run(body)
  }

  /** As operate, for a body that yields text: a cancelled operation yields "". */
  private async operateText(body: () => Promise<string>): Promise<string> {
    return (await this.operate(body)) ?? ""
  }

  /** A reconnected webview has lost its composer state; re-announce an open operation. */
  public announceOperation() {
    this._lifecycle.reannounce()
  }

  /**
   * Agent selection, as the composer's picker left it (stored the way the webview
   * stores global values). Until it is first switched, `twinny.chatTools`.
   */
  private agentMode(): boolean {
    return !currentTeamPolicy()?.agent?.off && isAgentSelectionEnabled(this._requestAgentSelection)
  }

  private async _managedCommandConfig(): Promise<ManagedCommandConfig> {
    const reading = await this._managedConfigSource?.effective()
    return reading?.state === "effective" ? reading.reading.config : { ...DEFAULT_COMMAND_CONFIG }
  }

  private async _managedCommandEngine(): Promise<ManagedExecutionEngine> {
    const config = await this._managedCommandConfig()
    if (!this._managedEngine) this._managedEngine = new ManagedExecutionEngine({ config })
    if (!this._managedEngineWaitSubscription) {
      this._managedEngineWaitSubscription = this._managedEngine.subscribe((event) => {
        if (!["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"].includes(event.type)) return
        // Completion facts are not authority for resumption until evidence finalization
        // reports the terminal boundary through managedTerminalCommands.
      })
    }
    return this._managedEngine
  }

  private _managedCommandScope(): ManagedCommandScope {
    const root = this.workspaceRoot() || os.tmpdir()
    return {
      projectId: PROJECT_FINGERPRINT,
      conversationId: this._activeConversationId ?? "conversation",
      ownerId: currentAccessHostKey(),
      securityContextId: currentAccessHostKey(),
      workspaceRoots: [root]
    }
  }

  private _managedEvidence(): CommandEvidenceAdapter | undefined {
    if (this._managedEvidenceAdapter) return this._managedEvidenceAdapter
    const store = this._todoRepository?.projectEvidenceStore()
    if (!store) return undefined
    this._managedEvidenceAdapter = new CommandEvidenceAdapter({
      writer: storeEvidenceWriter(store),
      storeScope: () => ({ projectId: PROJECT_FINGERPRINT }),
      toolName: "run_command"
    })
    return this._managedEvidenceAdapter
  }

  private _managedAuthorization(): AuthorizationSnapshot {
    const scope = this._managedCommandScope()
    return {
      ticketId: randomUUID(),
      scope,
      mode: "allow",
      workspaceRoots: scope.workspaceRoots,
      grantedAt: new Date().toISOString()
    }
  }

  private _activeProviderIdentity(): { provider?: string; model?: string } {
    const provider = this.getProvider()
    return provider
      ? { provider: provider.provider, model: provider.modelName }
      : {}
  }

  private async currentAgentSelection(requested?: AgentSelection): Promise<AgentSelection> {
    const state = this.context?.globalState
    const key = `${EVENT_NAME.twinnyGlobalContext}-${AGENT_SELECTION_STORAGE_KEY}`
    const stored = state?.get<unknown>(key)
    const startup = normalizeAgentStartupSelection(this.config.get<string>(AGENT_STARTUP_SELECTION_SETTING))
    const lastUsed = state?.get<unknown>(`${EVENT_NAME.twinnyGlobalContext}-${LAST_AGENT_SELECTION_STORAGE_KEY}`)
    const profiles = startup === "lastUsed" ? await this._agents.list().catch(() => []) : []
    const available = new Set(profiles.filter((profile) => profile.valid && profile.enabled && profile.userInvocable).map((profile) => profile.id))
    const selection = resolveAgentSelection(requested, stored, resolveStartupAgentSelection(startup, lastUsed, available))
    if (normalizeAgentSelection(stored) !== selection) {
      await state?.update(key, selection)
      this._bridge.emit(EVENT_NAME.twinnyGlobalContext, { key: AGENT_SELECTION_STORAGE_KEY, value: selection })
    }
    return selection
  }

  private async setAgentSelection(selection: AgentSelection): Promise<void> {
    const key = `${EVENT_NAME.twinnyGlobalContext}-${AGENT_SELECTION_STORAGE_KEY}`
    await this.context?.globalState.update(key, selection)
    this._bridge.emit(EVENT_NAME.twinnyGlobalContext, { key: AGENT_SELECTION_STORAGE_KEY, value: selection })
  }

  private async agentWorkspaceContext(view?: WorkspaceView): Promise<string> {
    const folders = workspace.workspaceFolders?.slice(0, 1) ?? []
    if (!folders.length) return "No workspace folder is open."
    let filesByRoot: Uri[][]
    try {
      filesByRoot = await Promise.all(folders.map((folder) => workspace.findFiles(
        new RelativePattern(folder, "**/*"),
        "**/{.git,node_modules,.venv,dist,build}/**,**/.env*,**/*.{pem,key,p12,pfx}",
        101
      )))
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      logger.warn(`Agent workspace inventory could not be generated: ${detail}`)
      return `Runtime workspace context (generated for this request): inventory unavailable: ${detail}`
    }
    const entries = folders.map((folder, index) => {
      const base = folder.uri.path.replace(/\/$/, "")
      const files = filesByRoot[index] ?? []
      const relative = files
        .filter((file) => file.path.startsWith(`${base}/`))
        .map((file) => file.path.slice(base.length + 1))
        .filter((name) => !/(^|\/)(\.git|node_modules|\.venv|secrets?)(\/|$)|(^|\/)\.env|\.(pem|key|p12|pfx)$/i.test(name))
        .filter((name) => index !== 0 || !view || view.visible(path.join(view.root, name)))
      return `Workspace root: ${folder.uri.toString()}\nPaths are relative to this root on the workspace extension host (including Remote/SSH workspaces). Current bounded file inventory:\n${relative.slice(0, 100).map((name) => `- ${name}`).join("\n")}${relative.length > 100 || files.length > 100 ? "\n- (inventory truncated; inspect with permitted tools)" : ""}`
    })
    const toolRootNote = folders.length > 1
      ? `Twinny's existing workspace tools operate on the first root (${folders[0].uri.toString()}); additional roots are listed for context only.`
      : "Use the listed workspace root for every relative path."
    return `Runtime workspace context (generated for this request):\n${entries.join("\n\n")}\n\n${toolRootNote}`
  }
  /**
   * Whether a command asks first: not when the composer's auto-run switch
   * is on (until it is first switched, `twinny.chatToolsCommands`), nor
   * when the user chose Always run for that exact command. Read for each
   * command, so either holds for the rest of the reply.
   */
  private commandMode(setting: ChatCommandMode, command: string): "ask" | "allow" {
    // A team that asks for every command is asked for every command.
    if (currentTeamPolicy()?.agent?.commands) return "ask"
    const state = this.context?.globalState
    const stored = state?.get<boolean>(`${EVENT_NAME.twinnyGlobalContext}-${GLOBAL_STORAGE_KEY.autoRunCommands}`)
    if (stored ?? setting === "allow") return "allow"
    const kept = state?.get<string[]>(`${EVENT_NAME.twinnyGlobalContext}-${GLOBAL_STORAGE_KEY.alwaysRunCommands}`)
    return kept?.includes(normalCommand(command)) ? "allow" : "ask"
  }

  /** The folder agent mode works in: the first workspace folder. */
  protected workspaceRoot(): string | undefined {
    return workspace.workspaceFolders?.[0]?.uri.fsPath
  }

  /**
   * The workspace as the tools will see it, when the user has tools on
   * and a folder open. Made once per reply: its ignore rules are read at
   * the start and hold until the end.
   */
  private toolsView(): WorkspaceView | undefined {
    if (!this.agentMode()) return undefined
    return this.workspaceView()
  }

  /** The open workspace under the same ignore and blocked-path policy the tools use, whether or not tools are on. */
  private workspaceView(): WorkspaceView | undefined {
    const root = this.workspaceRoot()
    if (!root) return undefined
    return new WorkspaceView(
      root,
      this.config.get<string[]>("embeddingIgnoredGlobs", []),
      openDocumentText,
      currentTeamPolicy()?.agent?.blockedPaths ?? [],
      // The other folders of the window, and the ones the user granted. The
      // setting is machine scope, so the user's own settings are the only place
      // it can be set.
      (workspace.workspaceFolders?.slice(1).filter((folder) => folder.uri.scheme === "file").map((folder) => folder.uri.fsPath) ?? []).concat(
        this.config.get<string[]>("chatToolsAllowedPaths", [])
      ),
      // Grants the user made in the chat, read live so a grant made mid-reply counts from the next call.
      () => this._accessStore.grants().map((grant) => ({ root: grant.root, real: grant.real, scope: grant.scope })),
      // Which version a read would answer from, so a recorded source reference can name it.
      openDocumentVersion
    )
  }

  /** Lets the user review and revoke the always grants for this host. Returns how many were revoked. */
  public async revokeAlwaysAccess(): Promise<number> {
    const picked = await pickAlwaysGrantsToRevoke(this._accessStore.always())
    if (!picked?.length) return 0
    return this._accessStore.revoke((grant) => picked.includes(grant))
  }

  public async revokeDestructiveProjectApprovals(): Promise<number> {
    const grants = this._destructiveApprovals.projectApprovals()
    if (!grants.length) return 0
    const picked = await window.showQuickPick(
      grants.map((grant) => ({
        label: `${grant.operation} · ${grant.resource}`,
        description: grant.projectHome,
        grant
      })),
      { title: "Twinny: revoke project destructive approvals", canPickMany: true, ignoreFocusOut: true }
    )
    if (!picked?.length) return 0
    return this._destructiveApprovals.revokeProject((grant) => picked.some((item: { grant: typeof grant }) => item.grant === grant))
  }

  public async evaluateTodoTask(scope: TodoWriteRequest, itemId: string): Promise<TodoListSnapshot> {
    await this.reviewTodoTasks(scope, itemId)
    return this._todoRepository!.getList(scope)
  }

  /** Records the outgoing tool definitions as a trusted host observation, only when they change for the active TODO. */
  public updateConfig() {
    super.updateConfig()
    forgetContextWindows()
    this._warnedCapacity.clear()
  }

  private contextOptions() {
    return {
      setting: this.config.get(CHAT_CONTEXT_WINDOW_SETTING, "Auto"),
      fallback: this.config.get(CHAT_CONTEXT_FALLBACK_SETTING, FALLBACK_CONTEXT_TOKENS)
    }
  }

  /** The size the composer's bar and footer show for a provider. */
  public async contextWindowOf(provider: TwinnyProvider): Promise<ContextWindowStatus> {
    const capacity = await this.contextCapacity(provider)
    return {
      tokens: capacity.tokens,
      source: capacity.source,
      confirmed: capacity.confirmed,
      assumed: capacity.assumed,
      basis: capacity.basis,
      ...(capacity.advertised === undefined ? {} : { advertised: capacity.advertised }),
      ...(capacity.slots === undefined ? {} : { slots: capacity.slots })
    }
  }

  /** Memory only; answers the bar's timer without any model or network call. */
  public contextUsageOf(conversationId: string | undefined): ContextUsage | null {
    return this._contextUsage.read(conversationId) ?? null
  }

  private async contextCapacity(provider: TwinnyProvider): Promise<ContextCapacity> {
    const capacity = await contextCapacityOf(provider, this.contextOptions())
    const key = `${provider.modelName}|${capacity.warning ?? ""}`
    if (capacity.warning && !this._warnedCapacity.has(key)) {
      this._warnedCapacity.add(key)
      logger.warn(`Chat context · ${provider.modelName}: ${capacity.warning}`)
    }
    return capacity
  }

  /** Each model request's estimate becomes the live usage until the server reports its own count. */
  private observeContext(provider: TwinnyProvider, conversationId: string | undefined, entry: ContextDiagnostics) {
    this.logContext(provider, entry)
    this._contextUsage.record(conversationId, usageForDisplay(entry))
  }

  private observeCounted(conversationId: string | undefined, step: number, breakdown: RequestBreakdown, promptTokens: number) {
    logger.trace(formatCountedTokens(step + 1, breakdown, promptTokens))
    this._contextUsage.record(conversationId, { ...this._contextUsage.read(conversationId), tokens: promptTokens, counted: true })
  }

  /** The full request for the trace log, only when `twinny.toolTrace.fullRequests` is on. */
  private fullRequestTrace(): ((step: number, payload: FullRequestPayload) => void) | undefined {
    if (!isToolRequestTraceEnabled(workspace.getConfiguration("twinny"))) return undefined
    return (step, payload) => {
      try {
        logger.trace(formatFullRequestTrace(step, payload))
      } catch (error) {
        logger.warn(`[ToolTrace] full request not written: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** Counts only; no prompt or tool content is logged. The projector's own counts are part of the line.
 */
  private logContext(provider: TwinnyProvider, entry: ContextDiagnostics) {
    logger.debug(formatContextLog(provider.modelName, entry))
  }

  /** Thresholds the provider-independent guard reads, and what it records. */
  private repetitionOptions(): Pick<ToolLoopOptions, "repetition" | "onRepetition"> {
    return {
      repetition: () => repetitionConfigFrom({
        enabled: this.config.get<boolean>("repetition.enabled", true),
        maxWindowChars: this.config.get<number>("repetition.maxWindowChars", 8192),
        minRepeatedUnits: this.config.get<number>("repetition.minRepeatedUnits", 8),
        minCodeLikeRepeatedUnits: this.config.get<number>("repetition.minCodeLikeRepeatedUnits", 24),
        minToolArgumentRepeatedUnits: this.config.get<number>("repetition.minToolArgumentRepeatedUnits", 10),
        minWordRepetitions: this.config.get<number>("repetition.minWordRepetitions", 12),
        minRepeatedChars: this.config.get<number>("repetition.minRepeatedChars", 40),
        maxRecoveryAttempts: this.config.get<number>("repetition.maxRecoveryAttempts", 2)
      }),
      onRepetition: (report) => {
        logger.warn(
          `Repetition ${report.recovered ? "recovered" : "reported"} · attempt ${report.attempt} of ${report.maxAttempts} · ${report.detection?.channel ?? "generated output"} ${report.detection?.pattern ?? "pattern"} ×${report.detection?.repetitions ?? 0} · ${report.metrics?.unitsCompared ?? 0} incremental comparisons over a ${report.metrics?.windowChars ?? 0}-character window`
        )
      }
    }
  }

  private generationOptions() {
    return {
      generationLimits: () => generationLimitsFrom({
        durationSeconds: this.config.get<number>("chatInferenceMaxDurationSeconds", GENERATION_LIMIT_DEFAULTS.durationSeconds),
        noProgressSeconds: this.config.get<number>("chatInferenceNoProgressSeconds", GENERATION_LIMIT_DEFAULTS.noProgressSeconds),
        outputTokens: this.config.get<number>("chatInferenceMaxOutputTokens", GENERATION_LIMIT_DEFAULTS.outputTokens)
      }),
      onProgress: (progress: import("../inference").InferenceProgressSnapshot) => {
        const operationId = this._lifecycle.contextOperationId ?? this._lifecycle.operationId
        if (progress.toolCallPreparations?.length) {
          for (const call of progress.toolCallPreparations) {
            this._steps.prepare(call.name, undefined, undefined, call.arguments, call.id)
          }
        }
        if (progress.phase === "generating-tool-call") {
          const names = progress.toolCallNames?.length
            ? progress.toolCallNames
            : progress.toolCallName
              ? [progress.toolCallName]
              : []
          for (const name of names) {
            this._steps.prepare(name, progress.toolCallTokens, progress.processingRate)
          }
        }
        const signature = inferenceProgressSignature(progress)
        if (signature === this._lastInferenceProgressSignature) return
        this._lastInferenceProgressSignature = signature
        logger.trace(
          `Chat inference UI · operation=${operationId ?? "unknown"} · request=${progress.requestId ?? "unknown"} · phase=${progress.phase} · telemetry=${progress.telemetryAvailable ? "available" : "unavailable"}`
        )
        diagnosticEvent("transport", "inference.progress.ui", {
          operationId,
          requestId: progress.requestId,
          provider: progress.providerId,
          model: progress.modelId
        }, progress)
        this._bridge.emit(
          EVENT_NAME.twinnyInferenceProgress,
          {
            operationId,
            requestId: progress.requestId,
            progress
          }
        )
      },
      onGenerationStop: (stop: GenerationStopped) => {
        logger.warn(`Chat · inference stopped (${stop.reason}, limit ${stop.limit}).`)
        const operationId = this._lifecycle.contextOperationId ?? this._lifecycle.operationId
        if (operationId) this._interrupted = operationId
        this._lifecycle.cancel("host-inference-limit")
      }
    }
  }

  private async reasoningEffortFor(provider: TwinnyProvider): Promise<ChatRequest["reasoningEffort"]> {
    if (provider.reasoningEffortAuto === true) return undefined
    const selected = normalizeReasoningEffort(
      provider.provider,
      provider.reasoningEffort
    )
    if (selected) return selected
    if (isOpenAICompatibleProvider(provider.provider)) {
      const probe = await serverProbeOf(provider)
      if (probe.reasoningEfforts?.includes("medium")) return "medium"
      return undefined
    }
    // Preserve the native OpenAI tool-loop default; Auto omits the field for
    // ordinary chat and all other provider types unless configured explicitly.
    return provider.provider === API_PROVIDERS.OpenAI ? "low" : undefined
  }

  private async recordRuntimeInventory(scope: TodoWriteRequest, itemId: string, tools: WorkspaceTools): Promise<void> {
    const names = tools.tools.map((tool) => tool.name).sort()
    const signature = names.join("\n")
    const key = `${scope.projectFingerprint}\n${scope.conversationId}\n${itemId}`
    if (this._runtimeInventorySignatures.get(key) === signature || !this._todoRepository) return
    const output = JSON.stringify({ outgoingToolCount: names.length, outgoingTools: names })
    await this._todoRepository.recordToolObservation(scope, {
      itemId,
      toolName: RUNTIME_INVENTORY_TOOL,
      arguments: {},
      output,
      evidenceOutput: output,
      failed: false,
      requestId: randomUUID()
    }).then(() => this._runtimeInventorySignatures.set(key, signature))
      .catch((error: unknown) => logger.error("[Todo] could not record the runtime tool inventory: " + String(error)))
  }

  /** The workspace for source reads, or none when its folder cannot be opened; its facts then read as unreadable, not as a failed reply. */
  private readableWorkspaceView(): WorkspaceView | undefined {
    try {
      return this.workspaceView()
    } catch (error) {
      logger.debug(`[Evidence] source reader unavailable: ${String(error)}`)
      return undefined
    }
  }

  /**
   * The boundary the project repository owns, which is where file validity is decided. A chat with no
   * repository has no boundary, and that does not make its evidence unverifiable: the paths below read
   * the source through the workspace view instead.
   */
  private evidenceBoundary(): SourceValidityBoundary | undefined {
    const repository = this._todoRepository
    if (!repository) return undefined
    // Before the database is open there is no boundary to read through.
    try {
      return repository.sourceValidity()
    } catch {
      return undefined
    }
  }

  /**
   * Stage 4: the one place a reported source event reaches the index the repository owns. Reporting is not deciding:
   * the boundary stays the single decider, and an event for a file no record names is refused here.
   */
  private recordSourceEvent(event: SourceEvent): void {
    const repository = this._todoRepository
    if (!repository) return
    try {
      const recorded = repository.dependencyIndex().noteEvent(event)
      if (recorded.event === undefined) logger.debug(`[Evidence] source event not recorded: ${redact(recorded.reason ?? "")}`)
    } catch (error) {
      logger.debug(`[Evidence] source event could not be recorded: ${String(error)}`)
    }
  }

  /**
   * The source the evidence paths read through: the boundary the repository owns. A workspace view is used
   * only when there is no repository to read through, so the text a criterion is judged against is the same
   * text validity was decided from.
   */
  private currentSourceReader(): CurrentSource | undefined {
    const boundary = this.evidenceBoundary()
    if (boundary) return boundary
    const view = this.readableWorkspaceView()
    if (!view) return undefined
    return async (path) => {
      try {
        return await view.text(view.resolve(path, "file"))
      } catch {
        return undefined
      }
    }
  }

  private async reviewTodoTasks(
    scope: TodoWriteRequest,
    itemId?: string,
    changes?: ReplyChangesView,
    options: { strict?: boolean; finalResponse?: string; signal?: AbortSignal; attempted?: Set<string> } = {}
  ): Promise<TodoEvaluation[]> {
    if (!this._todoRepository) return []
    const attempted = options.attempted ?? new Set<string>()
    await this.repairAdministrativePlan(scope)
    const reviews = await this._todoRepository.getReviewPackages(scope)
    const candidates = reviewCandidates(reviews, itemId).filter((review) => !attempted.has(review.task.id + "@" + review.task.version))
    if (!candidates.length) {
      if (itemId && reviews.some((review) => review.task.id === itemId && !dependenciesComplete(review))) {
        logger.debug("[Feedback] TODO " + itemId + " is awaiting completed dependencies before review")
        return []
      }
      if (itemId) throw new Error("This TODO is not awaiting evaluation")
      return []
    }
    const readCurrentSource = this.currentSourceReader()
    const hostDecided = new Set<string>()
    for (const review of candidates) {
      if (await hostDecidesReview(review, readCurrentSource)) hostDecided.add(review.task.id)
    }
    // Resolved even when every candidate is host-decided, so a deterministic verdict can still receive an observation.
    const { provider, error: providerError } = await this.roleProvider("Feedback", feedbackProviderSelection(workspace.getConfiguration("twinny")))
    if (!provider && hostDecided.size < candidates.length) {
      const message = "Feedback evaluation is unavailable: " + (providerError ?? "no Feedback provider is configured.")
      logger.warn(message)
      if (itemId || options.strict) throw new Error(message)
      this._bridge.emit(EVENT_NAME.twinnyNotification, message)
      return []
    }
    const requestFeedback = async (activeProvider: NonNullable<typeof provider>, system: string, user: string, purpose: "evaluation" | "assessment", signal?: AbortSignal): Promise<string> => {
      const controller = new AbortController()
      let timeout: ReturnType<typeof setTimeout>
      const abortFromExecution = () => controller.abort(signal?.reason)
      if (signal?.aborted) abortFromExecution()
      else signal?.addEventListener("abort", abortFromExecution, { once: true })
      const timedOut = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error("Feedback evaluator timed out after 30 seconds")
          controller.abort(error)
          reject(error)
        }, 30_000)
      })
      const stopped = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(controller.signal.reason)
        else controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true })
      })
      try {
        try {
          return await Promise.race([readText(resolveInferenceProvider(activeProvider).chat({
            model: activeProvider.modelName,
            messages: [
              { role: SYSTEM, content: system },
              { role: USER, content: user }
            ] as ChatCompletionMessage[],
            reasoningEffort: await this.reasoningEffortFor(activeProvider)
          }, { signal: controller.signal, trace: { operationId: `feedback-${purpose}-${randomUUID()}`, operationKind: "feedback", requestId: `request-${randomUUID()}`, provider: activeProvider.provider } })), timedOut, stopped])
        } catch (error) {
          throw new TodoEvaluationProviderError(redact(isCancelled(error) ? "Feedback evaluation was cancelled" : describeProviderError(error, activeProvider)))
        }
      } finally {
        clearTimeout(timeout!)
        signal?.removeEventListener("abort", abortFromExecution)
      }
    }
    const publishSnapshot = async () => {
      const snapshot = await this._todoRepository!.getList(scope)
      this._bridge.emit(TODO_EVENT_NAME.changed, snapshot)
    }
    let providerFailure: string | undefined
    const evaluations = await Promise.all(candidates.map(async (review) => {
      attempted.add(review.task.id + "@" + review.task.version)
      try {
        const evaluation = await evaluateTodoReview(this._todoRepository!, scope, review, async (correction, reconciliations) => {
          if (!provider) throw new Error("Host-decidable criteria must not be sent to Feedback")
          return requestFeedback(provider, todoReviewSystemPrompt, todoReviewInput(review, candidates.length === 1 ? changes : undefined, options.finalResponse, reconciliations) + (correction ? "\n\nCorrection required: " + correction : ""), "evaluation", options.signal)
        }, provider?.modelName ?? "host", {
          hasVerifiedFileChanges: taskHasVerifiedMutation(review),
          readCurrentSource,
          observer: provider ? { provider: provider.provider, model: provider.modelName } : undefined,
          observation: {
            // Scoring is observational: it runs without the execution signal, so a Stop cannot leave a verdict half-scored.
            request: (reconciliations) => provider
              ? requestFeedback(provider, todoObservationSystemPrompt, todoReviewInput(review, candidates.length === 1 ? changes : undefined, options.finalResponse, reconciliations), "assessment")
              : Promise.reject(new Error("No Feedback provider is configured.")),
            publish: publishSnapshot
          }
        })
        logger.debug("Feedback evaluation " + evaluation.decision + " for TODO " + review.task.id)
        await publishSnapshot()
        return evaluation
      } catch (error) {
        logger.warn("Feedback evaluation failed for TODO " + review.task.id + " (" + (error instanceof TodoEvaluationProviderError ? "provider" : "validation/parsing") + "): " + redact(error instanceof Error ? error.message : String(error)))
        if (itemId || options.strict) throw error
        if (error instanceof TodoEvaluationProviderError && !options.signal?.aborted) providerFailure ??= error.message
        return undefined
      }
    }))
    if (providerFailure) this._bridge.emit(EVENT_NAME.twinnyNotification, "Feedback evaluation failed (" + provider?.label + "): " + providerFailure)
    const results = evaluations.filter((evaluation): evaluation is TodoEvaluation => !!evaluation)
    if (!itemId && !options.signal?.aborted && results.some((evaluation) => evaluation.decision === "accept")) {
      // A verified task can unblock dependents; review them once, without repeating tasks already attempted in this call.
      return [...results, ...(await this.reviewTodoTasks(scope, undefined, changes, { ...options, attempted }))]
    }
    return results
  }

  private awaitingDeliveryIntent(execution: ExecutionReconciliationController) {
    return this._awaitingDelivery?.execution === execution ? this._awaitingDelivery.intent : undefined
  }

  private async reconcileIntentTurn(
    scope: TodoWriteRequest,
    intent: NonNullable<Awaited<ReturnType<TodoRepository["getActiveIntentContext"]>>>,
    finalResponse: string,
    changes: ReplyChangesView | undefined,
    view: WorkspaceView | undefined,
    workflow: ExecutionReconciliationController,
    recovery?: EditRecoveryNotice,
    failure?: { error: unknown; provider: TwinnyProvider; unrecordedTool: boolean }
  ): Promise<string | undefined> {
    if (!this._todoRepository || this.cancelled || workflow.isCancelled()) {
      if (this.cancelled) workflow.cancel()
      return undefined
    }
    if (recovery && (!recovery.fileVerified || !recovery.diagnosticsVerified)) {
      workflow.reconcile("blocked", recovery.reason)
      const state = recovery.fileVerified
        ? "File contents were restored and verified, but diagnostic verification was " + recovery.diagnosticsStatus + "."
        : "File contents could not be safely restored."
      this._generation.releaseHeld()
      this._bridge.emit(EVENT_NAME.twinnyAddMessage, { role: ASSISTANT, content: `Execution is blocked after edit recovery. ${state} ${recovery.reason}` })
      return undefined
    }

    const goal = intent.goal
    const requireChanges = taskRequiresWorkspaceChanges(intent.criteria)
    let evaluation: TodoEvaluation | undefined
    let reviewFailure: string | undefined
    let awaitingDependencies: string[] = []
    const before = await this._todoRepository.getList({ ...scope, includeCompleted: true })
    let current = before.items.find((item) => item.id === intent.task.id)

    // A failed request has no finished turn to judge, so Feedback does not review it.
    if (!failure && current && current.status !== "completed" && current.status !== "cancelled" && current.status !== "blocked") {
      if (current.status !== "in_review") {
        current = await this._todoRepository.updateItem(scope, {
          itemId: current.id,
          expectedVersion: current.version,
          patch: { status: "in_review" },
          actor: "model",
          requestId: randomUUID()
        })
      }
      await this.publishTodoSnapshot(scope)
      const reviewId = "feedback.review." + intent.planTaskId
      awaitingDependencies = intent.dependencies.filter((dependency) => dependency.status !== "completed").map((dependency) => dependency.title)
      if (!awaitingDependencies.length) this._steps.review(reviewId, `Feedback reviewing \`${intent.task.title}\``, "running")
      try {
        // A claim with unfinished prerequisites keeps its evidence and waits; Feedback is not consulted until they complete.
        const results = awaitingDependencies.length ? [] : await this.reviewTodoTasks(scope, current.id, changes, {
          strict: true,
          finalResponse,
          signal: this._executionAbort?.signal
        })
        evaluation = results.find((result) => result.taskId === intent.planTaskId)
        if (!evaluation && !awaitingDependencies.length) throw new Error("Independent evaluator returned no decision for the active task")
      } catch (error) {
        reviewFailure = error instanceof Error ? error.message : String(error)
        logger.error("[Execution] independent evaluation failed (" + (error instanceof TodoEvaluationProviderError ? "provider" : "validation/parsing") + "): " + redact(reviewFailure))
      }
      const accepted = !reviewFailure && evaluation?.decision === "accept"
      const verdict = reviewFailure
        ? `Feedback could not evaluate \`${intent.task.title}\`: ${reviewFailure}`
        : awaitingDependencies.length
          ? `Awaiting dependencies for \`${intent.task.title}\`: ${awaitingDependencies.join(", ")}`
          : accepted
            ? `Feedback accepted \`${intent.task.title}\``
            : `Feedback ${evaluation?.decision === "blocked" ? "blocked" : "rejected"} \`${intent.task.title}\`${evaluation?.explanation ? `: ${evaluation.explanation}` : ""}`
      if (!awaitingDependencies.length) this._steps.review(reviewId, verdict.slice(0, 300), accepted ? "done" : "failed", verdict.length > 300 ? verdict : undefined)
    }

    if (this.cancelled || workflow.state === "cancelled") {
      workflow.cancel()
      return undefined
    }

    if (!reviewFailure && !failure) {
      // Other plan tasks may hold pending claims; the active task was just evaluated and its new version excludes it.
      try {
        await this.reviewTodoTasks(scope, undefined, changes, {
          finalResponse,
          signal: this._executionAbort?.signal
        })
      } catch (error) {
        logger.warn("[Execution] turn-end Feedback sweep failed; pending claims remain in review: " + redact(error instanceof Error ? error.message : String(error)))
      }
    }

    const after = await this._todoRepository.getList({ ...scope, includeCompleted: true })
    current = after.items.find((item) => item.id === intent.task.id)
    if (reviewFailure && current?.status === "in_review") {
      current = await this._todoRepository.updateItem(scope, {
        itemId: current.id,
        expectedVersion: current.version,
        patch: { status: "in_progress" },
        actor: "model",
        requestId: randomUUID()
      })
      await this.publishTodoSnapshot(scope)
    }

    const allPlanTasks = after.items.filter((item) => item.source === "intent_compiler")
    const outstandingPlanTasks = allPlanTasks.filter((item) => item.status !== "completed")
    if (reviewFailure) {
      const reason = "Independent evaluator could not validate this task; no decision was persisted. " + reviewFailure
      workflow.reconcile("blocked", "evaluation-failed:" + intent.planTaskId)
      this._generation.releaseHeld()
      this._bridge.emit(EVENT_NAME.twinnyAddMessage, { role: ASSISTANT, content: "Execution is blocked: " + reason.slice(0, 800) })
      logger.warn("[Execution] progression blocked because evaluation failed for " + intent.planTaskId)
      return undefined
    }
    if (evaluation?.decision === "blocked" || current?.status === "blocked") {
      const reason = evaluation?.explanation ?? current?.blockedReason ?? "The active task is blocked."
      const alternative = evaluation?.decision === "blocked" ? undefined : await this._todoRepository.getActiveIntentContext(scope)
      if (!alternative || alternative.planTaskId === intent.planTaskId) {
        workflow.reconcile("blocked", "blocked:" + intent.planTaskId)
        this._generation.releaseHeld()
        this._bridge.emit(EVENT_NAME.twinnyAddMessage, {
          role: ASSISTANT,
          content: `Execution is blocked: ${reason.slice(0, 800)}`
        })
        logger.warn("[Execution] blocked: " + reason)
        return undefined
      }
      logger.warn("[Execution] task blocked; continuing with independent task " + alternative.planTaskId + ": " + reason)
    }

    if (allIntentTasksComplete(allPlanTasks.map((task) => task.status))) {
      // Task completion is not answer delivery: the held reply is shown only when its required values are current evidence.
      const verdict = await checkDelivery(
        finalResponse,
        intent.answer,
        await this._todoRepository.listAcceptedEvidence(scope),
        this.currentSourceReader()
      )
      if (verdict.outcome !== "delivered") {
        const outcome = workflow.reconcile("revise", `delivery:${intent.planId}:${verdict.outcome}:${verdict.detail}`, "none")
        if (outcome.continue) {
          this._generation.discardHeld()
          this._awaitingDelivery = { execution: workflow, intent }
          logger.warn(`[Execution] delivery withheld (${verdict.outcome}): ${verdict.detail}`)
          return verdict.correction
        }
        this._awaitingDelivery = undefined
        this._generation.releaseHeld({ reason: "delivery", detail: verdict.detail })
        const reason = `The answer was not delivered. ${outcome.reason ?? ""}`.trim()
        this._bridge.emit(EVENT_NAME.twinnyAddMessage, {
          role: ASSISTANT,
          content: `Execution stopped: ${reason}`,
          meta: {
            execution: {
              outcome: "delivery_rejected",
              conversationId: scope.conversationId,
              planId: intent.planId,
              reconciliation: outcome.state,
              verdict: verdict.outcome,
              verdictDetail: verdict.detail.slice(0, 800),
              correction: verdict.correction.slice(0, 800),
              answerWithheld: true,
              reason: reason.slice(0, 800)
            }
          }
        })
        logger.warn("[Execution] stopped: " + reason)
        return undefined
      }
      this._generation.releaseHeld()
      this._awaitingDelivery = undefined
      workflow.reconcile("accept", `accepted:${intent.planId}:${intent.revision}`)
      logger.info("[Execution] accepted after all intent-plan tasks were completed")
      return undefined
    }
    // Any other outcome of this turn is shown before its own messages.
    this._generation.releaseHeld()

    if (evaluation?.decision === "revise" || evaluation?.decision === "needs_evidence") {
      if (current?.status === "in_review") {
        current = await this._todoRepository.updateItem(scope, {
          itemId: current.id,
          expectedVersion: current.version,
          patch: { status: "in_progress" },
          actor: "model",
          requestId: randomUUID()
        })
      }
      await this.publishTodoSnapshot(scope)
    }

    const next = await this._todoRepository.getActiveIntentContext(scope)
    if (!next) {
      const packages = await this._todoRepository.getReviewPackages(scope, { includeOpen: true })
      const dependenciesMet = new Map(packages.map((review) => [review.task.id, review.dependencies.every((dependency) => dependency.status === "completed")]))
      const unresolved = outstandingPlanTasks.map((item) => ({ ...item, dependenciesMet: dependenciesMet.get(item.id) }))
      const state = classifyUnresolvedPlan(unresolved)
      const reason = unresolvedPlanMessage(state, unresolved)
      workflow.reconcile("blocked", state + ":" + intent.planTaskId)
      this._bridge.emit(EVENT_NAME.twinnyAddMessage, { role: ASSISTANT, content: `Execution is paused: ${reason}` })
      logger.warn(`[Execution] paused (${state}): ${reason}`)
      return undefined
    }

    const planRead = await this.readPlanOutline(this._todoRepository, scope)
    if (!planRead.loaded) {
      const diagnostics = recovery?.restored ? ` ${recovery.reason} Diagnostics: ${recovery.diagnostics}` : ""
      workflow.reconcile("blocked", "plan-unavailable:" + intent.planTaskId)
      this._bridge.emit(EVENT_NAME.twinnyAddMessage, {
        role: ASSISTANT,
        content: `Execution is paused: the TODO plan could not be read (${planRead.error.slice(0, 300)}).${diagnostics} Recorded observations and edit records are kept, and automatic continuation is withheld until the plan can be read again.`
      })
      logger.warn("[Execution] paused: TODO plan unavailable for " + intent.planTaskId)
      return undefined
    }

    // Progress is the open plan task moving on, or the set of unsatisfied criteria changing. TODO versions, status writes, and completion claims are not progress.
    const unsatisfied = evaluation?.criteria.filter((criterion) => criterion.status !== "passed") ?? []
    const progress = [next.planTaskId, ...unsatisfied.map((criterion) => `${criterion.criterionId}:${criterion.status}`)].join("\n")
    const decision = evaluation?.decision === "revise" ? "revise" : "needs_evidence"
    const passedCriteria = evaluation?.criteria.filter((criterion) => criterion.status === "passed").map((criterion) => criterion.criterion) ?? []
    const outcome = failure
      ? workflow.providerFailed(isRetryableProviderFailure(failure.error) && !failure.unrecordedTool, workflow.recordEvidence({ observations: next.observations ?? [], passedCriteria: [] }))
      : evaluation?.decision === "accept" || awaitingDependencies.length
        ? workflow.advanceAcceptedTask(progress)
        : workflow.reconcile(decision, progress, workflow.recordEvidence({ observations: next.observations ?? [], passedCriteria }))
    logger.debug(`[Execution] continuation task=${next.planTaskId} decision=${evaluation?.decision ?? "none"} state=${outcome.state} continue=${outcome.continue}${outcome.reason ? ` reason=${outcome.reason}` : ""}`)
    if (!outcome.continue) {
      const open = unsatisfied.map((criterion) => criterion.criterion)
      const detail = failure ? " Last provider error: " + describeProviderErrorPlain(failure.error, failure.provider) : ""
      const unresolved = failure || !evaluation ? "" : ` The task "${intent.task.title}" is unresolved, Feedback-rejected, and not verified complete.`
      const reason = failure?.unrecordedTool
        ? "A tool ran but its result could not be recorded in the task ledger before the provider failed, so resuming could repeat its effect."
        : (outcome.reason ?? "The autonomous execution retry budget was exhausted.") + (open.length ? ` Unsatisfied: ${open.slice(0, 3).join("; ")}.` : "") + unresolved + detail
      const execution: ExecutionDiagnostic["outcome"] = failure ? "failed" : outcome.state === "cancelled" ? "cancelled" : "stalled"
      this._bridge.emit(EVENT_NAME.twinnyAddMessage, {
        role: ASSISTANT,
        content: `Execution stopped: ${reason}`,
        meta: {
          execution: {
            outcome: execution,
            conversationId: scope.conversationId,
            planId: intent.planId,
            reconciliation: outcome.state,
            answerWithheld: false,
            reason: reason.slice(0, 800)
          }
        }
      })
      logger.warn("[Execution] stopped: " + reason)
      await pause(PROVIDER_RESUME_DELAY_MS, this._executionAbort?.signal).catch(() => undefined)
      if (this.cancelled || workflow.isCancelled()) {
        workflow.cancel()
        return undefined
      }
    }

    const feedback = recovery?.restored
      ? [recovery.reason, "Diagnostics: " + recovery.diagnostics, "The regression was rolled back. Reinspect diagnostics before making a corrected edit."]
      : failure
        ? [`The previous provider request did not finish (${describeProviderErrorPlain(failure.error, failure.provider)}). Nothing from it was recorded as a result. Resume from the verified observations below and do not repeat operations they cover.`]
        : reviewFailure
        ? [`Independent evaluation failed: ${reviewFailure}. Do not treat this as approval; continue with verifiable work.`]
        : awaitingDependencies.length
          ? [`The completion claim for ${intent.task.title} is preserved and waits for its prerequisites (${awaitingDependencies.join(", ")}). It is reviewed automatically once they verify, so do not resubmit it. Continue with the next unresolved task.`]
          : evaluation?.decision === "accept"
        ? [`The prior task was accepted. Begin the next unresolved task now: ${next.task.title}. Use the verified observations below instead of repeating source discovery.`]
        : [
            ...(evaluation?.problems ?? ["The requested outcome is not yet demonstrated."]),
            ...(evaluation?.correctiveInstructions ?? []),
            ...(evaluation?.criteria.filter((criterion) => criterion.status !== "passed").map((criterion) => `${criterion.status}: ${criterion.criterion}`) ?? [])
          ]
    if (view === undefined && requireChanges) feedback.push("No workspace editing tools are currently available; do not claim implementation completion.")
    const outline = planRead.outline
    const todoTargets = (outline?.tasks ?? [])
      .filter((task) => task.status !== "completed" && task.status !== "cancelled")
      .slice(0, 6)
      .map((task) => {
        const needs = task.unmetCriteria.length ? ` — needs evidence: ${task.unmetCriteria.slice(0, 3).join("; ")}` : ""
        const problem = task.problems.length ? ` — problem: ${task.problems[0]}` : ""
        return `${task.itemId} (version ${task.version}, ${task.status}): ${task.title}${needs}${problem}`
      })
    const nextOutline = outline?.tasks.find((task) => task.itemId === next.planTaskId)
    const nextEvaluation = next.planTaskId === intent.planTaskId ? evaluation : undefined
    const unmetCriteria = nextEvaluation
      ? nextEvaluation.criteria.filter((criterion) => criterion.status !== "passed").map((criterion) => criterion.criterion)
      : nextOutline?.unmetCriteria.length ? nextOutline.unmetCriteria : next.criteria.map((criterion) => criterion.description)
    const hostProven = (nextEvaluation?.criteria ?? []).flatMap((criterion) => {
      const ids = criterion.reconciliation?.outcome === "proven" ? criterion.reconciliation.supportingObservationIds : []
      return ids.length ? [`${criterion.criterion} — proven by the host from [${[...new Set(ids)].join("], [")}]; do not search or re-read for it`] : []
    })
    const unresolvedEvidence = next.planTaskId === intent.planTaskId
      ? (evaluation?.criteria ?? []).flatMap((criterion) => {
          if (criterion.status === "passed" || !criterion.reconciliation) return []
          const { outcome, supportingObservationIds, missing } = criterion.reconciliation
          const established = supportingObservationIds.length ? `established by [${supportingObservationIds.join("], [")}]` : "no trusted observation establishes it"
          const gap = missing.length ? `; missing: ${missing.slice(0, 3).join("; ")}` : ""
          return [`${criterion.criterion} — ${outcome}; ${established}${gap}`]
        })
      : []
    return continuationContext({
      goal,
      constraints: intent.constraints,
      task: `${next.planTaskId}: ${next.task.title}${next.task.details ? ` — ${next.task.details}` : ""}`,
      todoTargets,
      criteria: unmetCriteria,
      unresolvedEvidence,
      feedback,
      verifiedObservations: [
        ...hostProven,
        ...fitForSection((intent.observations ?? []).filter((observation) => !observation.failed).map((observation) => observationReference(observation)), EVIDENCE_BUDGET.recent, "verified observation(s)"),
        ...(changes?.files ?? []).slice(0, 5).map((file) => "Current reply change: " + file.path + " (" + file.status + ", +" + file.added + "/-" + file.removed + ")")
      ],
      failedActions: fitForSection(unresolvedFailures(intent.observations ?? [], workflow.executionId).map((observation) => observationReference(observation)), EVIDENCE_BUDGET.required, "unresolved failure(s)"),
      finalResponse
    })
  }

  /** A failed read is reported as such, never as an empty or completed plan. */
  private async readPlanOutline(
    repository: TodoRepository,
    scope: TodoWriteRequest
  ): Promise<{ loaded: true; outline: Awaited<ReturnType<TodoRepository["getPlanOutline"]>> } | { loaded: false; error: string }> {
    try {
      return { loaded: true, outline: await repository.getPlanOutline(scope) }
    } catch (error) {
      const message = redact(error instanceof Error ? error.message : String(error))
      logger.warn("[Execution] Could not read the TODO plan outline: " + message)
      return { loaded: false, error: message }
    }
  }

  /** Post the TODO repository's status when the plan is incomplete or any tool operation failed. */
  private async emitAuthoritativeReport(scope: TodoListRequest, executionId: string): Promise<void> {
    if (!this._todoRepository) return
    try {
      const outline = await this._todoRepository.getPlanOutline(scope)
      if (!outline || !outline.tasks.length) return
      const failed = await this._todoRepository.failedToolOperations(scope, executionId)
      const complete = outline.tasks.every((task) => task.status === "completed" || task.status === "cancelled")
      if (complete && !failed.length) return
      this._bridge.emit(EVENT_NAME.twinnyAddMessage, { role: ASSISTANT, content: authoritativeExecutionReport(outline, failed) })
    } catch (error) {
      logger.warn(`[Execution] Could not build the authoritative TODO report: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private activeTodoScope(): TodoWriteRequest | undefined {
    if (!this._todoRepository || !this._activeConversationId) return undefined
    return {
      projectFingerprint: PROJECT_FINGERPRINT,
      conversationId: this._activeConversationId,
      writer: this._activeConversationId
    }
  }
  /** Stage 7's settings reader for this project, read from the project home the repository uses. */
  private gitProjectHome(): string {
    try {
      return currentProjectTodoStorage().home
    } catch {
      return ""
    }
  }

  /** The user layer as the settings hold it: workflow mode, what an ordinary commit does, and the destination. Nothing here can hold a credential value, and the tagging opt-out is neither read nor shown. */
  private gitPreferences(): GitUserPreferences {
    const mode = this.config.get<string>("chatToolsGitWorkflow", "")
    const plainCommit = this.config.get<string>("chatToolsGitPlainCommit", "")
    const destination = this.config.get<Record<string, unknown>>("chatToolsGitDestination", {})
    return {
      ...(mode === "" && plainCommit === "" ? {} : { workflow: { ...(mode === "" ? {} : { mode }), ...(plainCommit === "" ? {} : { plainCommit }) } }),
      ...(Object.keys(destination).length === 0 ? {} : { destination })
    }
  }

  /** The restriction the host recorded for this conversation, read as it was given. It stands above every preset, and no argument a model writes can add to it or lift it. */
  private gitRestrictions(): GitTaskRestrictions {
    return readTaskRestrictions(this.config.get<Record<string, unknown>>("chatToolsGitRestrictions", {}))
  }

  /** What one call may do, decided by the host before the call runs. A file that cannot be read decides nothing. */
  private async gitCallDecision(): Promise<GitHostCallDecision> {
    const reading = await this._gitConfigSource.effective()
    if (reading.state === "invalid") return { publishes: false, basis: `${reading.path}: ${reading.reason}; nothing is decided from an unreadable file` }
    return decideGitCall(reading.reading, {}, this.gitRestrictions())
  }

  /** The existing approval path, asked separately for each typed request. What was answered for a commit covers no send, and neither covers force. */
  private approveGitRequest(request: GitOperationRequest): Promise<boolean> {
    const kind = request.kind
    if ((kind === "push" || kind === "commit" || kind === "prepare_commit" || kind === "create_branch" || kind === "switch_branch") &&
      this._gitApprovals.allows(kind, request.absolute)) {
      return Promise.resolve(true)
    }
    this._pendingGitApprovalRequest = request
    const detail = request.kind === "push"
      ? `git push to ${request.remote || "the configured remote"}/${request.branch || "the current branch"}`
      : `git ${request.kind} in ${request.absolute}`
    return this._steps.approve(detail, "change").finally(() => {
      if (this._pendingGitApprovalRequest === request) this._pendingGitApprovalRequest = undefined
    })
  }
  /** Stage 6's durable store for this conversation, when the host has a project to write to. */
  private gitDurableStore(): GitDurableBackend | undefined {
    const repository = this._todoRepository
    const scope = this.activeTodoScope()
    if (!repository || !scope) return undefined
    try {
      return repository.gitStore(scope)
    } catch (error) {
      logger.warn(`[Git] no durable store for this conversation: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /** The options the git tool runs with on this view: the stores, the host-derived policy for this conversation, and the durable store when the host has one. */
  private gitOptionsFor(): Omit<GitServiceOptions, "view"> {
    const durable = this.gitDurableStore()
    const conversationId = this._activeConversationId
    const repository = this._todoRepository
    const evidenceScope = repository && conversationId ? this.activeTodoScope() : undefined
    return {
      configSource: this._gitConfigSource,
      baselines: this._gitBaselines,
      ownership: this._gitOwnership,
      ...(conversationId === undefined ? {} : { conversationId }),
      hostKey: currentAccessHostKey(),
      projectKey: PROJECT_FINGERPRINT,
      ...(durable === undefined ? {} : { durable }),
      ...(repository === undefined || evidenceScope === undefined ? {} : {
        persistentEvidence: {
          observationsForPath: (path: string) => repository.projectObservations(evidenceScope, { path, limit: 200 }),
          successfulEdits: () => repository.listProjectSuccessfulEditOperations(evidenceScope),
          recordedLinks: (path: string) => repository.dependencyIndex().recordedLinks(path)
        }
      }),
      decision: () => this.gitCallDecision(),
      observations: (call) => this._recordedObservations.get(`${call.name}:${JSON.stringify(call.args)}`),
      policy: {
        restrictions: this.gitRestrictions(),
        approve: (request) => this.approveGitRequest(request)
      }
    }
  }

  /** The read-only status the settings panel shows for this project: what is in force, and where it came from. No credential value, and never the tagging opt-out. */
  public async gitStatus(): Promise<GitStatusDisplay> {
    const reading = await this._gitConfigSource.effective()
    if (reading.state === "invalid") return gitProblemDisplay(reading.path, reading.reason)
    return gitStatusDisplay(reading.reading, this.gitRestrictions())
  }

  /** Stage 2's hook, called at chat start: the baseline for this conversation, captured once from what the repository holds. A failure is reported, never guessed around. */
  private async captureGitBaseline(conversationId?: string): Promise<void> {
    const root = this.workspaceRoot()
    if (!conversationId || !root || !insideGitRepository(root)) return
    const captured = await this._gitBaselines.capture(conversationId, root)
    if ("code" in captured) logger.warn(`[Git] baseline not captured for ${conversationId}: ${captured.summary}`)
    else logger.debug(`[Git] baseline ${captured.baseline.id} for ${conversationId} at ${root}`)
  }


  /** Records what one of this chat's own tool calls wrote to a path, so the save the editor reports afterwards is read as the agent's contribution rather than the user's.
   * An approval or a denial is not recorded here: it permitted a change, it did not make one.
   */
  private markAgentWrite(file: string, digest: string): void {
    const conversationId = this._activeConversationId
    if (!conversationId) return
    this._agentOperationWrites.set(path.normalize(file), {
      conversationId,
      digest,
      expiresAt: Date.now() + 30 * 60 * 1000
    })
  }

  /**
   * Records each edit before the editor is asked for it, with the active task when there is one. Historical operation
   * states are evidence only and never gate a new edit. Without a conversation scope and a TODO store, the edit is
   * refused rather than run unrecorded.
   */
  private editOperationLedger(scope: TodoWriteRequest | undefined): EditOperationLedger {
    const repository = this._todoRepository
    if (!scope || !repository) {
      return async () => {
        throw new Error("the edit cannot be recorded without a conversation and its TODO store.")
      }
    }
    return async (operation) => {
      const root = this.workspaceRoot()
      const absolute = root ? path.join(root, operation.target) : undefined
      // The edit is the agent's own write, so the save the editor reports for it afterwards is read as the agent's contribution.
      if (absolute) this.markAgentWrite(absolute, operation.postDigest)
      const active = await repository.getActiveIntentContext(scope)
      await repository.beginEditOperation(scope, { ...operation, itemId: active?.task.id, ownerId: this._editOwnerId })
      return {
        settle: async (status, detail) => {
          if (!(await repository.settleEditOperation(scope, operation.id, status, detail))) {
            logger.info("Edit operation " + operation.id + " was already settled by reconciliation.")
          }
          if (absolute && (status === "succeeded" || status === "reconciled_applied")) {
            const reading = this._gitOwnership.for(scope.conversationId)
            if (!("code" in reading)) reading.note(factFromEditOperation(scope.conversationId, operation, absolute))
          }
        }
      }
    }
  }

  /**
   * Settles unresolved edits from the editor buffer (unsaved text included) rather than from the model's account. Only
   * the intended text settles as applied; the original text, or a create whose file is still absent, settles as absent
   * once no edit is running; anything else is diverged and left for the model to reread. Nothing is re-dispatched.
   * Operations from other conversations of this host are settled the same way, and an edit's own conversation is
   * not changed. An edit owned by another extension host, or by no recorded owner, is settled only when its intended
   * text is already present: absence is never inferred for it, because its sink may still be running elsewhere.
   * Returns a note for each settled outcome so the model can act on it.
   */
  private async reconcileEditOperations(target?: string): Promise<string[]> {
    const scope = this.activeTodoScope()
    const repository = this._todoRepository
    const root = this.workspaceRoot()
    if (!scope || !repository || !root) return []
    const notes: string[] = []
    for (const operation of await repository.listUnresolvedEditOperations(scope)) {
      if (target !== undefined && operation.target !== target) continue
      const owned = operation.ownerId === this._editOwnerId
      // A live sink still owns its edit and settles it itself, including any rollback it performs after the editor answers.
      if (owned && isEditOperationInFlight(operation.id)) continue
      const outcome = await this.decideEditOutcome(operation, path.join(root, operation.target))
      if (!owned && outcome.status !== "reconciled_applied" && operation.ownerLiveness !== "abandoned") {
        logger.info("Edit operation " + operation.id + " on " + operation.target + " is owned by a live or uncertain host and is not settled here.")
        continue
      }
      const settled = await repository.settleProjectEditOperation(scope, operation.id, operation.status, outcome.status, outcome.detail)
      logger.info("Reconciled edit operation " + operation.id + " on " + operation.target + ": " + outcome.status + (settled ? "" : " (already settled)"))
      if (!settled) continue
      const owner = operation.conversationId === scope.conversationId ? "" : " from another conversation of this project"
      if (outcome.status === "reconciled_applied") {
        notes.push(`${operation.target}: an earlier edit${owner} (${operation.id}) is already in the editor. It was recorded as applied and not repeated.`)
      } else if (outcome.status === "reconciled_absent") {
        notes.push(`${operation.target}: an earlier edit${owner} (${operation.id}) is not in the editor and was not repeated. Reread the target before editing it again.`)
      } else {
        notes.push(`${operation.target}: an edit (${operation.id}) changed outside the recorded edit and matches neither its original nor intended text. The edit was not retried; reread the target before editing it.`)
      }
    }
    return notes
  }

  private async decideEditOutcome(operation: UnresolvedEditOperation, file: string): Promise<{ status: Exclude<EditOperationStatus, "dispatched" | "succeeded" | "failed">; detail: string }> {
    try {
      const editorText = await this.editorTextOrAbsent(file)
      let diskText: string | undefined
      try {
        const bytes = await workspace.fs.readFile(Uri.file(file))
        diskText = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n/g, "\n")
      } catch (error) {
        if (error instanceof Error && "code" in error && (error as { code?: unknown }).code === "ENOENT") diskText = undefined
        else return { status: "diverged", detail: "The authoritative disk snapshot could not be read safely." }
      }
      if (diskText === undefined) {
        if (editorText !== undefined) return { status: "diverged", detail: "The editor and authoritative disk snapshot disagree because the file is missing on disk." }
        if (operation.preDigest === ABSENT_DIGEST) {
        return { status: "reconciled_absent", detail: "The file does not exist and no edit is running." }
        }
        return { status: "diverged", detail: "The target no longer exists on disk." }
      }
      if (editorText !== undefined && editorText.replace(/\r\n/g, "\n") !== diskText) {
        return { status: "diverged", detail: "The editor buffer matches neither the original nor the intended text." }
      }
      const current = editDigest(diskText)
      if (current === operation.postDigest) return { status: "reconciled_applied", detail: "The editor buffer holds the intended text." }
      if (current === operation.preDigest) return { status: "reconciled_absent", detail: "The editor buffer holds the original text and no edit is running." }
      return { status: "diverged", detail: "The editor buffer matches neither the original nor the intended text." }
    } catch (error) {
      return { status: "diverged", detail: "The target could not be read: " + (error instanceof Error ? error.message : String(error)) }
    }
  }

  /** The editor's text for a file, or undefined when the file does not exist. A file that exists but cannot be read throws. */
  private async editorTextOrAbsent(file: string): Promise<string | undefined> {
    try {
      return (await workspace.openTextDocument(Uri.file(file))).getText()
    } catch (error) {
      const exists = await fs.stat(file).then(() => true, () => false)
      if (exists) throw error
      return undefined
    }
  }

  /** Host reconciliation: an active plan that still holds administrative criteria is repaired before anything reads it. */
  private async repairAdministrativePlan(scope: TodoWriteRequest): Promise<void> {
    if (!this._todoRepository) return
    try {
      await reconcileAdministrativeCriteria(this._todoRepository, scope)
    } catch (error) {
      logger.warn(`[Feedback] Could not repair administrative criteria in the TODO plan: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Host state for one request: the active task and the plan, read as of this request. */
  private async planRequestContext(): Promise<string | undefined> {
    const preflight = this._evidencePreflight
    const scope = this.activeTodoScope()
    const recovery = this._editRecoveryNotes.length ? "Edit recovery:\n- " + this._editRecoveryNotes.join("\n- ") : undefined
    if (!scope || !this._todoRepository) return [preflight, recovery].filter(Boolean).join("\n\n") || undefined
    try {
      await this.repairAdministrativePlan(scope)
      await this.recordEvidenceCheck(scope)
      const outline = await this._todoRepository.getPlanOutline(scope)
      const windows = outline && outline.tasks.length
        ? await this.evidenceWindows(scope, outline.tasks.map((item) => item.itemId))
        : undefined
      const plan = outline && windows ? renderPlanContext(outline, windows.promoted, windows.promotedOmitted) : ""
      const task = await this.activeIntentTaskProjection()
      return [preflight, recovery, task, windows?.required, plan, windows?.recent].filter(Boolean).join("\n\n") || undefined
    } catch (error) {
      logger.warn(`[Intent] Could not load the TODO plan for this request: ${error instanceof Error ? error.message : String(error)}`)
      return [preflight, recovery].filter(Boolean).join("\n\n") || undefined
    }
  }

  /**
   * The evidence windows for one request. Required evidence and recent observations belong to the active task and this
   * execution. Promoted evidence is the project's ranked current facts, so a new conversation sees it without knowing IDs.
   */
  private async evidenceWindows(scope: TodoWriteRequest, planItemIds: string[]): Promise<{ required?: string; promoted: AcceptedFactStatus[]; promotedOmitted: number; recent?: string }> {
    const repository = this._todoRepository!
    const [facts, usage, active] = await Promise.all([
      repository.listAcceptedEvidence(scope),
      repository.promotionCandidates(scope),
      repository.getActiveIntentContext(scope)
    ])
    const projection = await projectEvidence({
      requestText: this._replyText,
      planItemIds,
      criteria: active?.criteria ?? [],
      executionId: this._activeExecution?.executionId,
      facts,
      usage,
      observations: active?.observations ?? [],
      observationText: observationReference,
      readCurrent: this.currentSourceReader()
    })
    return {
      required: renderRequiredEvidence(projection),
      promoted: projection.promoted,
      promotedOmitted: projection.omitted.promoted,
      recent: renderRecentObservations(projection)
    }
  }

  /**
   * Records this turn's accepted-evidence preflight as a host observation on the active task. The live project fact
   * count is read at record time, so it describes the store as the observation was made.
   */
  private async recordEvidenceCheck(scope: TodoWriteRequest): Promise<void> {
    const requestId = this._evidencePreflightCheck
    if (!requestId || !this._todoRepository) return
    try {
      const active = await this._todoRepository.getActiveIntentContext(scope)
      if (!active) return
      const live = (await this._todoRepository.listAcceptedEvidence(scope)).filter((fact) => !fact.supersededBy)
      const lookup = evidenceCheckRecord(live)
      await this._todoRepository.recordToolObservation(scope, {
        itemId: active.task.id,
        toolName: EVIDENCE_CHECK_TOOL,
        arguments: lookup.arguments,
        output: lookup.output,
        failed: false,
        requestId
      })
    } catch (error) {
      logger.warn(`[Preflight] could not record the accepted-evidence check: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Pushes the persisted list to the panel after a TODO transition, so the active view does not wait for a conversation switch. */
  private async publishTodoSnapshot(scope: TodoWriteRequest): Promise<void> {
    if (!this._todoRepository) return
    try {
      this._bridge.emit(TODO_EVENT_NAME.changed, await this._todoRepository.getList(scope))
    } catch (error) {
      logger.warn(`[Todo] snapshot publish failed: ${redact(error instanceof Error ? error.message : String(error))}`)
    }
  }

  /** Host preflight for an explicit evidence-first request. Only persisted, project-scoped facts reach the model. */
  private async runEvidencePreflight(text: string): Promise<string | undefined> {
    if (!this._todoRepository || !workspace.workspaceFolders?.length || !isEvidenceFirstRequest(text)) return undefined
    const request = {
      projectFingerprint: PROJECT_FINGERPRINT,
      conversationId: this._activeConversationId ?? ""
    }
    try {
      const facts = await this._todoRepository.listAcceptedEvidence(request)
      const preflight = await evidencePreflight(text, facts, this.currentSourceReader())
      this._evidencePreflightCheck = `evidence-check-${randomUUID()}`
      logger.debug(`[Preflight] project=${request.projectFingerprint.slice(0, 12)} status=${preflight.status} subjects=${preflight.subjects.join(",") || "-"} facts=${preflight.facts.map((fact) => `${fact.path}:${fact.startLine}-${fact.endLine}/${fact.verification}`).join(" ") || "-"} reason=${preflight.reason}`)
      return renderEvidencePreflight(preflight)
    } catch (error) {
      logger.warn(`[Preflight] Evidence preflight failed; the implementer falls back to twinny_evidence_lookup: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  private async activeIntentTaskProjection(): Promise<string> {
    if (!isFeedbackEnabled(workspace.getConfiguration("twinny"))) return ""
    const scope = this.activeTodoScope()
    if (!scope || !this._todoRepository) return ""
    try {
      const active = await this._todoRepository.getActiveIntentContext(scope)
      if (!active) return ""
      const assessment = await this.taskEvidenceAssessment(scope, active.task.id)
      const clip = (value: string, limit: number) => value.length > limit ? value.slice(0, limit - 1) + "…" : value
      const projection = {
        type: "twinny_active_intent_task",
        feedbackIsNonAuthoritative: true,
        plan: { id: active.planId, revision: active.revision, goal: clip(active.goal, 400) },
        constraints: active.constraints.slice(0, 3).map((value) => clip(value, 160)),
        task: {
          id: active.planTaskId,
          todoItemId: active.task.id,
          title: clip(active.task.title, 180),
          description: clip(active.task.details ?? "", 400),
          status: active.task.status,
          acceptanceCriteria: active.criteria.slice(0, 6).map((criterion) => clip(criterion.description, 180)),
          acceptanceCriteriaTruncated: active.criteria.length > 6,
          dependencies: active.dependencies.slice(0, 3).map((dependency) => ({
            id: dependency.id,
            title: clip(dependency.title, 120),
            status: dependency.status
          })),
          previousEvidence: active.evidence.slice(0, 2).map((evidence) => ({
            id: evidence.id,
            kind: clip(evidence.kind, 80),
            result: evidence.result,
            summary: clip(evidence.summary, 220)
          })),
          feedback: feedbackContext(active) || undefined,
          evidenceAssessment: assessment ? {
            state: assessment.state,
            evidenceRefs: assessment.evidenceRefs,
            note: "Existing accepted evidence appears to satisfy this task. It is not complete: submit a completion claim that cites these refs for review, or challenge the assessment with the reason and do the remaining work."
          } : undefined
        }
      }
      return "Active task from Twinny's native TODO plan (context only; preserve all other instructions; ids and revisions are TODO repository state, not workspace symbols):\n" + JSON.stringify(projection)
    } catch (error) {
      logger.warn(`[Intent] Could not load active task context: ${error instanceof Error ? error.message : String(error)}`)
      return ""
    }
  }

  /**
   * The host's assessment of an open task against existing accepted evidence. It is presented to the implementer and
   * never changes status; a submitted or completed task has no assessment to present.
   */
  private async taskEvidenceAssessment(scope: TodoWriteRequest, itemId: string): Promise<EvidenceAssessment | undefined> {
    if (!this._todoRepository) return undefined
    const review = (await this._todoRepository.getReviewPackages(scope, { includeOpen: true })).find((candidate) => candidate.task.id === itemId)
    if (!review || (review.task.status !== "pending" && review.task.status !== "in_progress")) return undefined
    return assessProvenTodo(review, this.currentSourceReader())
  }

  /**
   * Send the conversation; the reply joins it, so the next turn follows on.
   * With a `view`, the model may work in the workspace first.
   */
  private async run(
    provider: TwinnyProvider,
    prefix = "",
    view?: WorkspaceView,
    workflow?: ExecutionReconciliationController,
    checkpoints?: SafeEditCheckpoints
  ): Promise<string> {
    if (!workflow) this._executionAbort = new AbortController()
    const execution = workflow ?? new ExecutionReconciliationController({
      maxIterations: clampNumericSetting(this.config.get<number>("chatToolsReconciliationMaxIterations", 12), 1, 20, 12),
      maxNoProgress: clampNumericSetting(this.config.get<number>("chatToolsReconciliationMaxNoProgressTurns", 2), 1, 5, 2)
    })
    if (!workflow) this._activeExecution = execution
    let toolNotes: string | undefined
    let toolTranscript: ChatCompletionMessage[] | undefined
    let instructionFiles = (): string[] => []
    let tracked: ReplyChanges | undefined
    let changed: ReplyChangesView | undefined
    let recoveryNotice: EditRecoveryNotice | undefined
    const checkpointBytes = clampNumericSetting(
      this.config.get<number>("chatToolsCheckpointStorageBytes", 5 * 1024 * 1024),
      64 * 1024,
      64 * 1024 * 1024,
      5 * 1024 * 1024
    )
    const activeCheckpoints = checkpoints ?? (view
      ? createSafeEditCheckpoints(this._extensionContext.globalStorageUri, {
          enabled: this.config.get<boolean>("chatToolsCheckpointsEnabled", true),
          maxBytes: checkpointBytes
        })
      : undefined)
    this._safeEditCheckpoints = activeCheckpoints
    const usage: ToolLoopUsage = {}
    let outOfSteps = false
    const providerFailures: unknown[] = []
    // Asked now, so the reply can say how much of the context it used.
    void this.contextCapacity(provider)
    this._steering = []
    this._steerable = !!view
    // Every model turn, including an automatic continuation after Feedback,
    // is generating from here on; the chat shows its tool steps while it does.
    this._lastInferenceProgressSignature = undefined
    this._bridge.emit(EVENT_NAME.twinnyOnLoading, {
      continuation: execution.continuations,
      operationId: this._lifecycle.contextOperationId ?? this._lifecycle.operationId
    })
    const hooks = {
      onNotes: (notes: string | undefined) => (toolNotes = notes),
      onTranscript: (messages: ChatCompletionMessage[]) => (toolTranscript = messages.length ? messages.map((message) => ({ ...message })) : undefined),
      onUsage: (counted: ToolLoopUsage) => {
        Object.assign(usage, counted)
        if (provider.provider === API_PROVIDERS.Copilot && counted.currentTokens !== undefined) {
          this._contextUsage.record(this._activeConversationId, {
            tokens: counted.currentTokens,
            counted: true,
            ...(counted.tokenLimit !== undefined ? { tokenLimit: counted.tokenLimit } : {}),
            ...(counted.systemTokens !== undefined ? { systemTokens: counted.systemTokens } : {}),
            ...(counted.conversationTokens !== undefined ? { conversationTokens: counted.conversationTokens } : {}),
            ...(counted.toolDefinitionsTokens !== undefined ? { toolDefinitionsTokens: counted.toolDefinitionsTokens } : {})
          })
        }
        if (
          provider.provider === API_PROVIDERS.Copilot &&
          counted.tokenLimit !== undefined
        ) {
          rememberContextProbe(provider, {
            confirmed: [{
              source: "runtime",
              tokens: counted.tokenLimit
            }],
            advertised: counted.tokenLimit,
            promptTokens: counted.tokenLimit,
            totalTokens: counted.tokenLimit
          })
        }
        if (provider.provider === API_PROVIDERS.Copilot) {
          diagnosticEvent("transport", "copilot.sdk.request_usage", {
            conversationId: this._activeConversationId,
            operationId: this._lifecycle.contextOperationId ?? this._lifecycle.operationId,
            provider: provider.provider,
            model: provider.modelName
          }, {
            promptTokens: counted.promptTokens,
            completionTokens: counted.completionTokens,
            currentTokens: counted.currentTokens,
            tokenLimit: counted.tokenLimit,
            systemTokens: counted.systemTokens,
            conversationTokens: counted.conversationTokens,
            toolDefinitionsTokens: counted.toolDefinitionsTokens,
            aiCredits: counted.aiCredits,
            premiumRequestCost: counted.premiumRequestCost,
            itemized: counted.itemized
          })
        }
      },
      onTools: (tools: WorkspaceTools) => (instructionFiles = () => tools.instructionFiles?.() ?? []),
      onChanges: (changes: ReplyChanges) => (tracked = changes),
      onOutOfSteps: () => {
        outOfSteps = true
        const id = this._lifecycle.contextOperationId ?? this._lifecycle.operationId
        if (id) this._stepLimitOperations.add(id)
      },
      onToolResult: async (call: ToolCall, result: ToolResult) => {
        // A declined command ran nothing, todo tools record their own results, and a retrieval is recorded by the
        // service as one access event: its text is not stored again as model-visible evidence content (§4.3).
        if (!isRecordableToolResult(call, result)) return undefined
        const repository = this._todoRepository
        const scope = repository ? this.activeTodoScope() : undefined
        if (!repository || !scope) {
          execution.markUnrecordedTool()
          logger.debug(`[Evidence] result of ${call.name} has no project store to record in`)
          return undefined
        }
        const recorder: ToolResultRecorder = {
          repository,
          scope,
          ...(view ? { sourceOrigin: (path: string) => view.originOf(path) } : {}),
          /* Stage 6's durable store, so the record names the observation this call produced. */
          durable: this.gitDurableStore()
        }
        const invocationId = randomUUID()
        let itemId: string | undefined
        try {
          // The active task is provenance, never the right to record: a chat with no plan still records
          // what its tools actually did, and nothing is invented to justify storing it.
          const active = await repository.getActiveIntentContext(scope)
          itemId = active?.task.id
          const observation = await recordToolResult(recorder, call, result, { invocationId, executionId: execution.executionId, itemId })
          this._recordedObservations.set(`${call.name}:${JSON.stringify(call.args)}`, observation.id)
          return observation.id
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          execution.markUnrecordedTool()
          await reportRecordFailure(recorder, call, invocationId, reason, itemId)
          return undefined
        }
      }
    }
    const todoScope = this.activeTodoScope()
    const intentAtStart = todoScope && this._todoRepository ? await this._todoRepository.getActiveIntentContext(todoScope) : undefined
    if (todoScope && intentAtStart && this._todoRepository && intentAtStart.criteria.some((criterion) => criterion.verification.kind === "command_exit_status" && criterion.verification.execution === "after_activation")) {
      // A reply start is where a run-again requirement takes effect; earlier runs no longer satisfy it.
      await this._todoRepository.activateRequirement(todoScope, intentAtStart.task.id, randomUUID())
    }
    const todoOnly = !view && !!todoScope
    const onCatastrophic = async (notice: EditRecoveryNotice) => {
      recoveryNotice = notice
      if (!notice.fileVerified) logger.error("[Execution] edit recovery failed to restore file contents: " + notice.reason)
      else if (!notice.diagnosticsVerified) logger.warn("[Execution] file contents restored; diagnostic verification " + notice.diagnosticsStatus + ": " + notice.reason)
      if (todoScope && intentAtStart && this._todoRepository) {
        await this._todoRepository.addEvidence(todoScope, {
          itemId: intentAtStart.task.id,
          kind: "automatic_edit_recovery",
          summary: `${notice.reason}\nFile verified: ${notice.fileVerified}; diagnostics: ${notice.diagnosticsStatus}.\n${notice.diagnostics}`.slice(0, 2000),
          result: notice.fileVerified ? "observed" : "failed",
          requestId: randomUUID()
        })
        await this._todoRepository.recordToolObservation(todoScope, {
          itemId: intentAtStart.task.id,
          toolName: "automatic_edit_recovery",
          arguments: { fileVerified: String(notice.fileVerified), diagnosticsVerified: String(notice.diagnosticsVerified) },
          output: `${notice.reason}\nFile verified: ${notice.fileVerified}; diagnostics: ${notice.diagnosticsStatus}.\n${notice.diagnostics}`.slice(0, 2000),
          failed: !notice.fileVerified || !notice.diagnosticsVerified,
          executionId: execution.executionId,
          requestId: randomUUID()
        })
      }
    }
    const inventoryHooks = {
      ...hooks,
      onTools: (tools: WorkspaceTools) => {
        hooks.onTools(tools)
        if (todoScope && intentAtStart) void this.recordRuntimeInventory(todoScope, intentAtStart.task.id, tools)
      }
    }
    const client = view
      ? await this.toolsClient(provider, view, inventoryHooks, intentAtStart?.goal, activeCheckpoints, onCatastrophic)
      : todoOnly && todoScope
        ? await this.todoToolsClient(provider, todoScope, inventoryHooks)
        : resolveAgentInferenceProvider(provider)
    const reply = await this._generation.generate(
      client,
      { model: provider.modelName, messages: this._conversation },
      provider,
      prefix,
      {
        toolNotes: () => toolNotes,
        toolTranscript: () => toolTranscript,
        reasoningInterruption: () => {
          void this.refreshReasoningInterruptionConfig()
          return this._reasoningInterruptionConfig
        },
        reasoningInterruptionHandled: () => !!view || todoOnly,
        onReasoningInterruption: (metrics) => this.recordReasoningInterruptionMetrics(metrics),
        onProgress: (progress) => this.generationOptions().onProgress?.(progress),
        keepEmpty: () => ((!!view || todoOnly) && this._steps.steps.length > 0) || this.replyTask()?.state === "paused",
        // A reply that must state verified values is held until the delivery gate has checked it.
        hold: () => !!todoScope && isFeedbackEnabled(workspace.getConfiguration("twinny")) && !!(intentAtStart ?? this.awaitingDeliveryIntent(execution))?.answer?.length,
        // What the reply changed, read once it is over and kept for undo.
        settle: async () => {
          if (!tracked?.touched) return
          const record = await tracked.record()
          if (!record) return
          try {
            this.changes().store.save(record)
            changed = viewOf(record)
            if (this._activeConversationId) {
              const reading = this._gitOwnership.for(this._activeConversationId)
              if (!("code" in reading)) {
                for (const fact of factsFromReplyChangeRecord(record, this._activeConversationId)) reading.note(fact)
              }
            }
          } catch (error) {
            logger.warn(`Chat · could not keep what the reply changed: ${error}`)
          }
        },
        changes: () => changed,
        onFailure: (error) => {
          providerFailures.push(error)
        },
        meta: () => {
          const capacity = knownContextCapacity(provider, this.contextOptions())
          const task = this.replyTask()
          const instructions = instructionFiles()
          return {
            ...(instructions.length ? { instructions } : {}),
            ...(usage.promptTokens ? { promptTokens: usage.promptTokens } : {}),
            ...(usage.completionTokens ? { completionTokens: usage.completionTokens } : {}),
            ...(capacity ? { contextWindow: capacity.tokens } : {}),
            ...(outOfSteps ? { outOfSteps: true } : {}),
            ...(task ? { task } : {})
          }
        }
      }
    ).finally(() => {
      this._steerable = false
      this._steering = []
    })
    // The reply carries its steps now (the chat took them with it).
    this._steps.handOff()
    if (reply) {
      this._conversation = [
        ...this._conversation,
        { role: ASSISTANT, content: reply }
      ]
    }
    const feedbackEnabled = isFeedbackEnabled(workspace.getConfiguration("twinny"))
    if (this.cancelled) execution.cancel()
    let intentForTurn = intentAtStart ?? this.awaitingDeliveryIntent(execution)
    // A plan started with this message is written alongside the reply; it
    // is awaited (bounded, and cancelled with the turn) before reconciling.
    if (!intentForTurn && reply !== undefined && !this.cancelled && feedbackEnabled && todoScope && this._todoRepository) {
      const planning = this._feedbackPlanner.pending()
      if (planning) {
        const outcome = await planning
        logger.debug("[Feedback] plan outcome for this turn: " + outcome.status)
        if (outcome.status === "planned" && !this.cancelled) {
          intentForTurn = await this._todoRepository.getActiveIntentContext(todoScope)
        }
      }
    }
    // A provider failure resumes or stops through the controller; it is never sent to Feedback as a finished turn.
    const failure = providerFailures.length ? { error: providerFailures[0], provider, unrecordedTool: execution.hasUnrecordedTool } : undefined
    if ((reply !== undefined || failure) && !this.cancelled && feedbackEnabled && todoScope && intentForTurn) {
      const priorSteps = new Set(this._steps.steps)
      const continuation = await this.reconcileIntentTurn(todoScope, intentForTurn, reply, changed, view, execution, recoveryNotice, failure)
      // Whatever the gate did not withhold is shown before the continuation or any later message.
      this._generation.releaseHeld()
      // Reviews run after this reply was saved; the webview attaches them to it.
      const late = this._steps.steps.filter((step) => step.name === "feedback" && !priorSteps.has(step))
      if (late.length) this._bridge.emit(EVENT_NAME.twinnyReplySteps, late)
      this._steps.handOff()
      if (continuation && execution.claimContinuation() && !this.cancelled) {
        this._conversation = [...this._conversation, { role: USER, content: continuation }]
        logger.debug("[Execution] continuing automatically after independent reconciliation")
        execution.continuationStarted()
        return this.run(provider, CONTINUATION_PREFIX, view, execution, activeCheckpoints)
      }
    } else if (reply !== undefined && !failure && feedbackEnabled && todoScope) {
      void this.reviewTodoTasks(todoScope, undefined, changed).catch((error) => {
        logger.error("Automatic TODO evaluation could not load review tasks: " + (error instanceof Error ? error.message : String(error)))
      })
    }
    // A held reply whose turn never reached the gate (cancelled, or not tracked) is shown as it stood, marked when the user stopped it.
    this._generation.releaseHeld(this.cancelled ? { reason: "stopped" } : undefined)
    if (!this.cancelled && (!recoveryNotice || recoveryNotice.restored)) await activeCheckpoints?.clear()
    if (reply !== undefined && feedbackEnabled && todoScope) await this.emitAuthoritativeReport(todoScope, execution.executionId)
    if (this._activeExecution === execution) {
      this._executionAbort = undefined
      this._activeExecution = undefined
    }
    return reply
  }

  /**
   * The tool steps this reply may take: `twinny.chatToolsMaxSteps` as the tool loop
   * should have it, bounded by the range that setting declares. When the number the
   * settings hold is not the number the loop gets, the chat is told which is which,
   * so a reply that ran out of steps is judged by the limit it really had.
   */
  private agentStepsForReply(): number {
    const limit = agentStepLimit(this.config.get<number>("chatToolsMaxSteps", DEFAULT_MAX_STEPS), DEFAULT_MAX_STEPS)
    const notice = agentStepLimitNotice(limit)
    if (notice) {
      logger.warn(`[ToolSteps] ${notice}`)
      this._bridge.emit(EVENT_NAME.twinnyNotification, notice)
    }
    return limit.effective
  }

  private async loadToolInstructionOverrides(): Promise<void> {
    const user = this.config.get<unknown>("toolInstructions", {})
    toolInstructionCatalog.applyLoadedDocument(user, "user")
    const root = workspace.workspaceFolders?.[0]?.uri.fsPath
    if (!root || !workspace.isTrusted || !this.config.get<boolean>("toolInstructionsProjectOverridesEnabled", false)) {
      toolInstructionCatalog.applyLoadedDocument([], "project")
      return
    }
    try {
      const raw = await fs.readFile(path.join(root, ".twinny", "tool-instructions.json"), "utf8")
      toolInstructionCatalog.applyLoadedDocument(JSON.parse(raw), "project")
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        logger.warn(`[ToolInstructions] project file rejected: ${error instanceof Error ? error.message : String(error)}; retaining last valid project configuration`)
      } else {
        toolInstructionCatalog.applyLoadedDocument([], "project")
      }
    }
  }

  private clampedNoProgressSteps(): number {
    return clampNumericSetting(
      this.config.get<number>("chatToolsMaxNoProgressSteps", 8),
      2,
      100,
      8
    )
  }

  private async abePolicyFor(provider: TwinnyProvider): Promise<AbePolicy> {
    const base: AbePolicy = {
      enabled: this.config.get<boolean>("experimentalAbeEnabled", false),
      preferred: this.config.get<AbeProfile>("experimentalAbeProfile", "square"),
      accepted: this.config.get<AbeProfile[]>("experimentalAbeAcceptedProfiles", ["square"])
    }
    const settingConfig = this.config.get<AbeProviderModelConfig>("experimentalAbeProviders", {})
    let fileConfig: AbeProviderModelConfig | undefined
    const root = workspace.workspaceFolders?.[0]?.uri.fsPath
    if (root) {
      try {
        const raw = await fs.readFile(path.join(root, ".twinny", "tool-descriptions.json"), "utf8")
        fileConfig = JSON.parse(raw) as AbeProviderModelConfig
      } catch {
        // Missing or malformed project description files leave base settings intact.
      }
    }
    const config = fileConfig
      ? { ...settingConfig, ...fileConfig, providers: { ...settingConfig?.providers, ...fileConfig?.providers }, models: { ...settingConfig?.models, ...fileConfig?.models } }
      : settingConfig
    return resolveAbePolicy(base, config, provider.provider, provider.modelName)
  }

  private async abeInstructionFor(provider: TwinnyProvider): Promise<string> {
    const policy = await this.abePolicyFor(provider)
    if (!policy.enabled) return ""
    let config = this.config.get<AbeProviderModelConfig>("experimentalAbeProviders", {})
    const root = workspace.workspaceFolders?.[0]?.uri.fsPath
    if (root) {
      try {
        const raw = await fs.readFile(path.join(root, ".twinny", "tool-descriptions.json"), "utf8")
        const fileConfig = JSON.parse(raw) as AbeProviderModelConfig
        config = { ...config, ...fileConfig, providers: { ...config?.providers, ...fileConfig?.providers }, models: { ...config?.models, ...fileConfig?.models } }
      } catch {
        // Missing or malformed project description files leave settings intact.
      }
    }
    const fallback = abeEncodingInstructions(policy)
    return resolveAbeEncodingDescription(config, provider.provider, provider.modelName, policy.preferred, fallback)
  }

  /**
   * The provider's client with the workspace's tools: reading and
   * searching (by meaning too, when there is an index), what the language
   * servers know, editing files and running commands, each as the
   * settings say.
   */
  private async todoToolsClient(
    provider: TwinnyProvider,
    scope: TodoWriteRequest,
    hooks: {
      onNotes(notes: string | undefined): void
      onTranscript(messages: ChatCompletionMessage[]): void
      onUsage(usage: ToolLoopUsage): void
      onTools(tools: WorkspaceTools): void
      onChanges(changes: ReplyChanges): void
      onOutOfSteps(): void
      onToolResult(call: ToolCall, result: ToolResult): Promise<string | undefined>
    }
  ) {
    this._steps.reset()
    const conversationId = this._activeConversationId
    const available = todoWorkspaceTools(this._todoRepository!, scope, () => {
      void this._todoRepository!.getList(scope).then((snapshot) => this._bridge.emit(TODO_EVENT_NAME.changed, snapshot)).catch((error) => {
        logger.error(`Native TODO snapshot refresh failed: ${error}`)
      })
    }, this.todoToolOptions())
    const root = this.workspaceRoot() || os.tmpdir()
    const managedView = new WorkspaceView(root)
    const team = currentTeamPolicy()?.agent
    const managedConfig = await this._managedCommandConfig()
    const managed = workspaceTools(managedView, [], {
      commands: team?.commands === "off"
        ? undefined
        : managedTerminalCommands(
            (command) => this.commandMode(team?.commands === "off" ? "off" : this.config.get<ChatCommandMode>("chatToolsCommands", "ask"), command),
            () => this._managedCommandEngine(),
            () => this._managedCommandConfig(),
            () => this._managedCommandScope(),
            () => this._managedAuthorization(),
            (command) => this._steps.approve(command, "command", { always: !team?.commands }),
            {
              lifetime: this._lifetime.signal,
              evidence: () => this._managedEvidence(),
              hostDelivery: () => this._hostDelivery,
              onTerminalFinalized: (record) => this.resumeManagedWaits(record.executionId, record.scope)
            }
          ),
      managedCommands: this._managedEngine
        ? {
            engine: this._managedEngine,
            config: managedConfig,
            scope: () => this._managedCommandScope(),
            authorization: () => this._managedAuthorization(),
            onWait: (request) => {
              const operationId = this._lifecycle.operationId ?? `op-${Date.now()}`
              const scope = this._managedCommandScope()
              const authorization = this._managedAuthorization()
              let resolveWait: () => void = () => undefined
              const waitPromise = new Promise<void>((resolve) => { resolveWait = resolve })
              this._managedWaitFinalization = { executionIds: request.executionIds, promise: waitPromise, resolve: resolveWait }
              this._managedWaitRegistrations.set(`${request.executionIds.join(",")}:${request.condition}`, {
                executionIds: request.executionIds,
                condition: request.condition,
                scope,
                operationId,
                authorization,
                lifecycle: this._managedLifecycleState
              })
            },
            onWaitSettled: async (request, result) => {
              const key = `${request.executionIds.join(",")}:${request.condition}`
              if (result.state !== "satisfied") {
                this._managedWaitRegistrations.delete(key)
                this.clearManagedWaitRegistrations(result.state === "wait_timeout" ? "timeout" : "cancellation", request.executionIds)
                return
              }
              const registration = this._managedWaitRegistrations.get(key)
              if (registration && this._managedLifecycleState === "active") {
                await this.waitForManagedEvidence(request.executionIds)
              }
            },
            onCancel: (executionIds) => this.clearManagedWaitRegistrations("cancellation", executionIds)
          }
        : undefined
    })
    const managedNames = new Set(["run_command", "run_command_status", "run_command_wait", "run_command_read_output", "run_command_cancel", "run_command_session", "run_command_batch"])
    const combined: WorkspaceTools = {
      ...available,
      tools: [
        ...available.tools,
        ...managed.tools.filter((tool) => managedNames.has(tool.name))
      ],
      async run(call, context) {
        const todoTool = available.tools.find((tool) => tool.name === call.name)
        if (todoTool) return todoTool.run(call.args, context)
        const managedTool = managed.tools.find((tool) => managedNames.has(tool.name) && tool.name === call.name)
        if (managedTool) return managedTool.run(call.args, context)
        return { output: `Unknown native managed or TODO tool: ${call.name}`, summary: "rejected an unknown native tool", failed: true }
      }
    }
    const reader = await this.evidenceAccessFor(scope)
    const current = reader === undefined ? undefined : await this.currentResolverFor(scope)
    const writer = reader === undefined ? undefined : await this.favouritesFor(scope)
    const offered = reader ? withEvidenceTools(combined, reader, current, writer) : combined
    this._registeredTools.register(offered.tools)
    // TODO tools are always offered: agent profile tool restrictions must not hide task tracking.
    logger.debug(`[ToolTrace] outgoing=${offered.tools.length} native TODO tools: ${offered.tools.map((tool) => tool.name).join(", ")}`)
    hooks.onTools(offered)
    const maxResultChars = clampNumericSetting(
      this.config.get<number>("chatToolsMaxResultChars", DEFAULT_RESULT_CHARS),
      MIN_RESULT_CHARS,
      MAX_RESULT_CHARS,
      DEFAULT_RESULT_CHARS
    )
    await this.offerManagedHostEvents(this._lifecycle.operationId ?? `op-${Date.now()}`, 1, false)
    const projectorRead = readProjectorSettings((key, fallback) => this.config.get(key, fallback))
    const projectionFacts = reader ? (ids: readonly string[]) => reader.projectionFacts(ids) : undefined
    if (projectorRead.problems.length) logger.warn(`[Context] projector settings not applied: ${projectorRead.problems.join("; ")}`)
    const projectorFunction = (segments: import("../context/projector").ProjectedSegment[], settings: import("../context/projector").ProjectorSettings, context: { plan: import("../tools/budget").ContextPlan; estimator: TokenEstimator; overheadChars: number }) => project(segments, settings, context)
    return withTools(resolveAgentInferenceProvider(provider), offered, {
      mode: toolModeFor(provider.provider),
      provider: provider.provider,
      model: provider.modelName,
      abe: await this.abePolicyFor(provider),
      abeInstruction: await this.abeInstructionFor(provider),
      maxSteps: this.agentStepsForReply(),
      maxNoProgressSteps: this.clampedNoProgressSteps(),
      ...this.generationOptions(),
      ...this.repetitionOptions(),
      reasoningInterruption: () => {
        void this.refreshReasoningInterruptionConfig()
        return this._reasoningInterruptionConfig
      },
      onReasoningInterruption: (metrics) => this.recordReasoningInterruptionMetrics(metrics),
      maxResultChars,
      reasoningEffort: await this.reasoningEffortFor(provider),
      contextWindow: () => this.contextCapacity(provider),
      onContext: (entry) => this.observeContext(provider, conversationId, entry),
      stepLines: false,
      registeredTools: this._registeredTools.tools,
      projectorSettings: () => readProjectorSettings((key, fallback) => this.config.get(key, fallback)).settings,
      project: projectorFunction,
      projectionFacts,
      steering: () => this.takeSteering(),
      requestContext: () => this.managedRequestContext(),
      conversationId: () => conversationId,
      promptContinuityDiagnostics: workspace.getConfiguration("twinny").get<boolean>("debug.promptContinuity", false),
      onOutOfSteps: hooks.onOutOfSteps,
      onNotes: hooks.onNotes,
      onTranscript: hooks.onTranscript,
      onUsage: hooks.onUsage,
      onRequest: (chars, step, mode, tokens, breakdown) => {
        logger.debug(`Chat TODO tools · request ${step + 1} (${mode}, ${provider.provider}) · ${formatCount(chars)} chars, about ${formatCount(tokens)} tokens`)
        logger.trace(formatRequestBreakdown(step + 1, mode, breakdown))
      },
      onRequestPayload: this.fullRequestTrace(),
      onRequestCounted: (step, breakdown, promptTokens) => {
        void this.markManagedHostEventsDelivered(this._lifecycle.operationId ?? `op-${Date.now()}`)
        this.observeCounted(conversationId, step, breakdown, promptTokens)
      },
      onToolStart: (start) => this._steps.start(start),
      onToolResult: hooks.onToolResult,
      reuseStoredResult: reader ? storedResultAnswerer(reader) : undefined,
      onStep: (step) => {
        this._steps.finish(step)
        logger.debug(`Chat TODO tools · ${step.summary}`)
      },
      onTrim: (results, tokens) => logger.debug(`Chat TODO tools · trimmed ${results} older result${results === 1 ? "" : "s"} (now about ${formatCount(tokens)} tokens)`),
      onBudget: (entry) => logger.debug(`Chat TODO tools · ${describeResultBudget(entry)}`),
      onFallback: (reason) => logger.warn(`Chat TODO tools · provider fell back to text tool calls: ${reason}`),
      onEnd: () => {
        void this.acknowledgeManagedHostEvents()
        this._steps.settle()
      }
    })
  }

  /**
   * Stage 2's read-only access service for this project, as the repository scopes it. Without a project row there
   * is no window to offer, and an unavailable window must not fail a reply: `query_evidence` is simply not
   * registered, so no message can recommend a tool that is not there.
   */
  private async evidenceAccessFor(scope: TodoWriteRequest | undefined) {
    if (!this._todoRepository || !scope) return undefined
    try {
      return await this._todoRepository.evidenceAccess(scope)
    } catch (error) {
      logger.warn(`[Evidence] no read-only access service for this chat: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /**
   * Stage 5's explicit stale-to-current lookup, read through the access service, boundary and index the
   * repository owns. It grants nothing: the host's own path rules are what decide a refusal here, as they do
   * for every other call this chat makes.
   */
  private async currentResolverFor(scope: TodoWriteRequest | undefined): Promise<CurrentEvidenceResolver | undefined> {
    if (!this._todoRepository || !scope) return undefined
    try {
      const view = this.workspaceView()
      return await this._todoRepository.currentResolution(scope, { refused: (absolute) => view?.refusal(absolute) })
    } catch (error) {
      logger.debug(`[Evidence] no current resolver for this chat: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
  /**
   * Stage 6's single-item preference write for this project, as the repository scopes it: it writes only the
   * preference and its request record, decides no state, and is offered only when the host holds this chat's
   * project scope. Without it the tool is not registered, so no message can recommend a tool that is not there.
   */
  private async favouritesFor(scope: TodoWriteRequest | undefined): Promise<FavouriteService | undefined> {
    if (!this._todoRepository || !scope) return undefined
    try {
      return await this._todoRepository.favourites(scope)
    } catch (error) {
      logger.debug(`[Evidence] no preference writer for this chat: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }


  private async toolsClient(
    provider: TwinnyProvider,
    view: WorkspaceView,
    hooks: {
      onNotes(notes: string | undefined): void
      onTranscript(messages: ChatCompletionMessage[]): void
      onUsage(usage: ToolLoopUsage): void
      onTools(tools: WorkspaceTools): void
      onChanges(changes: ReplyChanges): void
      onOutOfSteps(): void
      onToolResult(call: ToolCall, result: ToolResult): Promise<string | undefined>
    },
    intentGoal: string | undefined,
    checkpoints: SafeEditCheckpoints | undefined,
    onCatastrophic: (notice: EditRecoveryNotice) => Promise<void>
  ) {
    this._steps.reset()
    const conversationId = this._activeConversationId
    // The team's rules only ever tighten what the developer set.
    const team = currentTeamPolicy()?.agent
    const commandMode = team?.commands === "off" ? "off" : this.config.get<ChatCommandMode>("chatToolsCommands", "ask")
    const editMode = team?.edits === "review" ? "review" : this.config.get<ChatEditMode>("chatToolsEdits", "apply")
    const changes = new ReplyChanges(view.root, openDocumentText)
    const mutationsBlocked = new Map<string, boolean>()
    const mutateKey = (file: string) => path.resolve(view.root, file)
    const safety = {
      goal: intentGoal,
      checkpoints,
      diagnosticMonitor: new DiagnosticRegressionMonitor(
        clampNumericSetting(this.config.get<number>("chatToolsRegressionErrorSpike", 20), 10, 1000, 20),
        clampNumericSetting(this.config.get<number>("chatToolsRegressionCumulativeErrors", 40), 20, 2000, 40)
      ),
      mutations: mutationsBlocked,
      canMutate: (file?: string) => !file || !mutationsBlocked.has(mutateKey(file)),
      blockMutations: (files: string[], reconcileOnFreshBaseline: boolean) => {
        for (const file of files) mutationsBlocked.set(mutateKey(file), reconcileOnFreshBaseline)
      },
      clearMutations: (files: string[]) => {
        for (const file of files) mutationsBlocked.delete(mutateKey(file))
      },
      reconcileMutations: (files: string[]) => {
        for (const file of files) {
          const key = mutateKey(file)
          if (mutationsBlocked.get(key) === true) mutationsBlocked.delete(key)
        }
      },
      onCatastrophic,
      refreshIndex: this._workspaceSearch?.refresh?.bind(this._workspaceSearch),
      runEditCommand: this._editCommands,
      recordEditOperation: this.editOperationLedger(this.activeTodoScope()),
      markAgentWrite: (file: string, digest: string) => this.markAgentWrite(file, digest),
      recordSuccessfulAutomaticDeletion: (file: string) => this._destructiveApprovals.recordSuccessfulAutomaticDeletion(file),
      firstDeletionAutoAllow: () => this.config.get<boolean>("chatToolsFirstDeletionAutoAllow", true),
      authorizeDeletion: (file: string, context: DeletionAuthorizationContext) => this._destructiveApprovals.authorizeDeletion(file, context)
    }
    hooks.onChanges(changes)
    const approveChange = (
      detail: string,
      approval: "command" | "change",
      options?: { operation?: "remove" | "move" | "rename" | "delete-recreate"; resource?: string; forceApproval?: boolean }
    ) => options?.operation && options.resource && !options.forceApproval && this._destructiveApprovals.hasExplicitApproval(options.operation, options.resource)
      ? Promise.resolve(true)
      : this._steps.approve(detail, approval, options)
    const search = this._search
    const maxResultChars = clampNumericSetting(
      this.config.get<number>("chatToolsMaxResultChars", DEFAULT_RESULT_CHARS),
      MIN_RESULT_CHARS,
      MAX_RESULT_CHARS,
      DEFAULT_RESULT_CHARS
    )
    const todoScope = this._todoRepository && this._activeConversationId ? {
      projectFingerprint: PROJECT_FINGERPRINT,
      conversationId: this._activeConversationId,
      writer: this._activeConversationId
    } : undefined
    const reader = await this.evidenceAccessFor(todoScope)
    const writer = reader === undefined ? undefined : await this.favouritesFor(todoScope)
    const managedConfig = await this._managedCommandConfig()
    let available = workspaceTools(view, [], {
      /* Stage 7: the git tool's stores and the host-derived policy for this conversation, on the same tool name and the same approval path as every other call. */
      gitOptions: this.gitOptionsFor(),
      gitCallDecision: () => this.gitCallDecision(),
      fingerprintIndex: fingerprintIndexOf(this._workspaceSearch),
      openFiles: () => workspace.textDocuments
        .filter((document) => document.uri.scheme === "file")
        .map((document) => document.uri.fsPath),
      access: createAccessPreflight({ store: this._accessStore, view, approve: chatAccessApprover }),
      evidence: reader ? { access: reader, favourites: writer } : undefined,
      edits: editorEdits(view, editMode, approveChange, changes, safety, this.config.get<EditorVisibility>("chatToolsEditorVisibility", "background")),
      editor: editorKnowledge(view, editMode, approveChange, changes, safety),
      ...readFileSettings((key, fallback) => this.config.get(key, fallback)),
      todos: this._todoRepository && todoScope ? {
        repository: this._todoRepository,
        scope: todoScope,
        options: this.todoToolOptions(),
        onChanged: () => {
          void this._todoRepository!.getList(todoScope).then((snapshot) => this._bridge.emit(TODO_EVENT_NAME.changed, snapshot)).catch((error) => {
            logger.error(`Native TODO snapshot refresh failed: ${error}`)
          })
        }
      } : undefined,
      commands:
        commandMode === "off"
          ? undefined
          : managedTerminalCommands(
              (command) => this.commandMode(commandMode, command),
              () => this._managedCommandEngine(),
              () => this._managedCommandConfig(),
              () => this._managedCommandScope(),
              () => this._managedAuthorization(),
              (command) => this._steps.approve(command, "command", { always: !team?.commands }),
              {
                place: this.config.get<ChatCommandPlace>("chatToolsCommandsRunIn", "background"),
                onOutput: (output) => this._steps.progress(output),
                onStart: (stop) => this._steps.stoppable(stop),
                lifetime: this._lifetime.signal,
                changes,
                visible: (file) => view.visible(file),
                ownership: (before, after, changed) => {
                  if (!this._activeConversationId) return
                  const reading = this._gitOwnership.for(this._activeConversationId)
                  if ("code" in reading) return
                  for (const fact of factsFromCommandSnapshot(before, after, changed, this._activeConversationId)) {
                    reading.note(fact)
                  }
                },
                evidence: () => this._managedEvidence(),
                hostDelivery: () => this._hostDelivery,
                onTerminalFinalized: (record) => this.resumeManagedWaits(record.executionId, record.scope)
              }
            ),
      managedCommands: this._managedEngine
        ? {
            engine: this._managedEngine,
            config: managedConfig,
            scope: () => this._managedCommandScope(),
            authorization: () => this._managedAuthorization(),
            onWait: (request) => {
              const operationId = this._lifecycle.operationId ?? `op-${Date.now()}`
              const scope = this._managedCommandScope()
              const authorization = this._managedAuthorization()
              let resolveWait: () => void = () => undefined
              const waitPromise = new Promise<void>((resolve) => { resolveWait = resolve })
              this._managedWaitFinalization = { executionIds: request.executionIds, promise: waitPromise, resolve: resolveWait }
              this._managedWaitRegistrations.set(`${request.executionIds.join(",")}:${request.condition}`, {
                executionIds: request.executionIds,
                condition: request.condition,
                scope,
                operationId,
                authorization,
                lifecycle: this._managedLifecycleState
              })
            },
            onWaitSettled: async (request, result) => {
              const key = `${request.executionIds.join(",")}:${request.condition}`
              if (result.state !== "satisfied") {
                this._managedWaitRegistrations.delete(key)
                this.clearManagedWaitRegistrations(result.state === "wait_timeout" ? "timeout" : "cancellation", request.executionIds)
                return
              }
              const registration = this._managedWaitRegistrations.get(key)
              if (registration && this._managedLifecycleState === "active") {
                await this.waitForManagedEvidence(request.executionIds)
              }
            },
            onCancel: (executionIds) => {
              this.clearManagedWaitRegistrations("cancellation", executionIds)
            }
          }
        : undefined,
      codeSearch: search?.available
        ? indexSearch(search, () =>
            Number(
              this.context?.globalState.get(
                `${EVENT_NAME.twinnyGlobalContext}-${EXTENSION_CONTEXT_NAME.twinnyRerankThreshold}`
              )
            )
          )
        : undefined,
      // A team that takes commands away takes MCP servers too: neither can be undone.
      mcp:
        !mcpAllowed(team) || !this._activeMcpTools.length
          ? undefined
          : this._mcp.sink(
              (detail, tool) => this.approveMcp(detail, tool),
              () => this.config.get<boolean>("mcpNeverAskAgain", false) && !currentTeamPolicy()?.agent?.commands,
              this._activeMcpTools
            )
    })
    // workspaceTools supplies the model-facing tool definitions, including
    // MCP wrappers. McpToolSpec is a separate type and must not be concatenated
    // with executable Tool objects or mistaken for an `isMcp` property.
    const mcpNames = new Set(this._activeMcpTools.map((tool) => tool.name))
    const nativeTools = available.tools.filter((tool) => !mcpNames.has(tool.name))
    const allAvailableNames = [
      ...nativeTools.map((tool) => tool.name),
      ...this._activeMcpTools.map((tool) => `${tool.server}/${tool.tool}`)
    ]
    logger.debug(`[ToolTrace] discovered=${nativeTools.length} native, ${this._activeMcpTools.length} MCP`)

    // This override ignores only the selected profile's tool list. Workspace,
    // team, MCP enablement, and execution-approval restrictions still apply.
    const requestedTools = this.config.get<boolean>("agents.ignoreAgentToolRestrictions", false)
      ? undefined
      : this._activeAgent?.profile.tools
    const selection = resolveAgentToolSelection(requestedTools, nativeTools, this._activeMcpTools)
    logger.debug("[ToolTrace] eligible=" + selection.native.length + " native, " + selection.mcp.length + " MCP")
    const adaptiveExposure = this.config.get<boolean>("chatToolsAdaptiveExposureEnabled", false)
    const projection = projectTaskRelevantTools(selection.native, selection.mcp, intentGoal ?? "", adaptiveExposure)
    const permittedNames = new Set([...selection.native, ...selection.mcp].map((tool) => tool.name))
    const schemaChars = (tools: typeof available.tools) => JSON.stringify(tools.map(toolDefinition)).length
    const beforeSchemaChars = schemaChars(available.tools.filter((tool) => permittedNames.has(tool.name)))

    // Select by the actual model-facing names. Native and MCP metadata stay
    // separate; the returned WorkspaceTools object still contains Tool values.
    const selectedNames = new Set([
      ...projection.native.map((tool) => tool.name),
      ...projection.mcp.map((tool) => tool.name)
    ])
    available = {
      ...available,
      tools: available.tools.filter((tool) => selectedNames.has(tool.name))
    }

    if (requestedTools === undefined && this._activeAgent?.profile.tools !== undefined) {
      const exposed = projection.native.length + projection.mcp.length
      this._agentToolDiagnostic = `Ignored the agent profile's tool restrictions; ${exposed} eligible tool${exposed === 1 ? "" : "s"} exposed to the provider.`
      logger.warn(this._agentToolDiagnostic)
      this._bridge.emit(EVENT_NAME.twinnyNotification, this._agentToolDiagnostic)
    } else if (selection.explicit && (selection.unmatched.length || (!selection.native.length && !selection.mcp.length))) {
      this._agentToolDiagnostic = agentToolSelectionDiagnostic(
        requestedTools,
        selection.unmatched,
        allAvailableNames,
        selection.native.length + selection.mcp.length
      )
      logger.warn(this._agentToolDiagnostic)
      this._bridge.emit(EVENT_NAME.twinnyNotification, this._agentToolDiagnostic)
    }

    // These are the definitions passed to the tool loop; the provider may
    // subsequently choose native or text-mode tool serialization.
    const outgoingNames = available.tools.map((tool) => tool.name)
    const outgoingSchemaChars = schemaChars(available.tools)
    logger.debug(`[ToolTrace] outgoing=${outgoingNames.length} tools: ${outgoingNames.join(", ")}`)
    for (const tool of available.tools) logger.trace(`[ToolTrace] schema ${tool.name}: ${JSON.stringify(toolDefinition(tool)).length} chars`)
    if (adaptiveExposure) logger.debug("[ToolTrace] adaptive projection retained " + projection.native.length + " native, " + projection.mcp.length + " MCP; excluded=" + (projection.excluded.map((entry) => entry.name + " (" + entry.reason + ")").join(", ") || "none") + "; schema chars " + beforeSchemaChars + " (~" + Math.ceil(beforeSchemaChars / 4) + " tokens) -> " + outgoingSchemaChars + " (~" + Math.ceil(outgoingSchemaChars / 4) + " tokens)")
    const missingFromOutgoing = [...selectedNames].filter((name) => !outgoingNames.includes(name))
    // The inventory is recorded for every reply, not only when a selected tool is missing: a reply that sends
    // exactly what was selected still has its own set, and an earlier reply's set must not be carried into it.
    this._registeredTools.register(available.tools)
    if (missingFromOutgoing.length) {
      logger.warn(`[ToolTrace] selected tools absent from outgoing definitions: ${missingFromOutgoing.join(", ")}`)
    }
    hooks.onTools(available)

    const projectorReadTools = readProjectorSettings((key, fallback) => this.config.get(key, fallback))
    if (projectorReadTools.problems.length) logger.warn(`[Context] projector settings not applied: ${projectorReadTools.problems.join("; ")}`)
    await this.offerManagedHostEvents(this._lifecycle.operationId ?? `op-${Date.now()}`, 1, false)
    const projectorFunctionTools = (segments: import("../context/projector").ProjectedSegment[], settings: import("../context/projector").ProjectorSettings, context: { plan: import("../tools/budget").ContextPlan; estimator: TokenEstimator; overheadChars: number }) => project(segments, settings, context)
    return withTools(resolveAgentInferenceProvider(provider), available, {
      mode: toolModeFor(provider.provider),
      provider: provider.provider,
      registeredTools: available.tools.map((tool) => tool.name),
      projectorSettings: () => readProjectorSettings((key, fallback) => this.config.get(key, fallback)).settings,
      project: projectorFunctionTools,
      projectionFacts: reader ? (ids: readonly string[]) => reader.projectionFacts(ids) : undefined,
      model: provider.modelName,
      abe: await this.abePolicyFor(provider),
      abeInstruction: await this.abeInstructionFor(provider),
      maxSteps: this.agentStepsForReply(),
      maxNoProgressSteps: this.clampedNoProgressSteps(),
      ...this.generationOptions(),
      ...this.repetitionOptions(),
      reasoningInterruption: () => {
        void this.refreshReasoningInterruptionConfig()
        return this._reasoningInterruptionConfig
      },
      onReasoningInterruption: (metrics) => this.recordReasoningInterruptionMetrics(metrics),
      maxResultChars,
      reasoningEffort: await this.reasoningEffortFor(provider),
      contextWindow: () => this.contextCapacity(provider),
      onContext: (entry) => this.observeContext(provider, conversationId, entry),
      stepLines: false,
      steering: () => this.takeSteering(),
      requestContext: () => this.managedRequestContext(),
      conversationId: () => conversationId,
      promptContinuityDiagnostics: workspace.getConfiguration("twinny").get<boolean>("debug.promptContinuity", false),
      onOutOfSteps: hooks.onOutOfSteps,
      onNotes: hooks.onNotes,
      onTranscript: hooks.onTranscript,
      onUsage: hooks.onUsage,
      onRequest: (chars, step, mode, tokens, breakdown) => {
        logger.debug(`Chat tools · request ${step + 1} (${mode}, ${provider.provider}) · ${formatCount(chars)} chars, about ${formatCount(tokens)} tokens`)
        logger.trace(formatRequestBreakdown(step + 1, mode, breakdown))
      },
      onRequestPayload: this.fullRequestTrace(),
      onRequestCounted: (step, breakdown, promptTokens) => {
        void this.markManagedHostEventsDelivered(this._lifecycle.operationId ?? `op-${Date.now()}`)
        this.observeCounted(conversationId, step, breakdown, promptTokens)
      },
      onToolStart: (start) => this._steps.start(start),
      onToolResult: hooks.onToolResult,
      reuseStoredResult: reader ? storedResultAnswerer(reader) : undefined,
      shouldStop: () => false,
      onStep: (step) => {
        this._steps.finish(step)
        logger.debug(`Chat tools · ${step.summary}`)
      },
      onTrim: (results, tokens) =>
        logger.debug(
          `Chat tools · trimmed ${results} older tool result${results === 1 ? "" : "s"} to fit the context (now about ${formatCount(tokens)} tokens)`
        ),
      onBudget: (entry) => logger.debug(`Chat tools · ${describeResultBudget(entry)}`),
      onFallback: (reason, what) =>
        logger.warn(
          what === "tools"
            ? `Chat tools · ${provider.modelName} refused native tool calls, using the text protocol: ${reason}`
            : `Chat tools · ${provider.modelName} does not take a reasoning effort, carrying on without: ${reason}`
        ),
      // A step cut off by a stop or a failure is marked so before the
      // reply (and its steps) are saved.
      onEnd: () => {
        void this.acknowledgeManagedHostEvents()
        this._steps.settle()
      }
    })
  }

  private async buildTemplateConversation(
    template: string,
    context?: string
  ): Promise<ChatCompletionMessage[]> {
    const { language } = getLanguage()
    const { prompt, selection } = await this._context.templatePrompt(
      template,
      language,
      context
    )

    this._bridge.emit(EVENT_NAME.twinnySetTab, WEBUI_TABS.chat)
    this._bridge.emit(EVENT_NAME.twinnyAddMessage, {
      role: USER,
      content:
        `${kebabToSentence(template)}\n\n\n<pre><code>${selection}</code></pre>`.trim() ||
        " ",
      // Like a typed turn, the conversation keeps the question; what the
      // workspace search adds is for this reply only.
      prompt: prompt.trim()
    })

    const rag = TEMPLATES_WITH_RAG.includes(template)
      ? await this._context.ragContext(selection, new Set())
      : undefined
    const content =
      (rag ? `${prompt}\n\nAdditional Context:\n${rag}` : prompt).trim() || " "

    return [...this._conversation, { role: USER, content }]
  }
}
