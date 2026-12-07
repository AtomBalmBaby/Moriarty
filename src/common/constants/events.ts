/**
 * Channel names for the extension <-> webview protocol.
 *
 * These are just the *names*. The payload each name carries is declared once,
 * for both sides, in `src/common/messaging/protocol.ts` — and a compile-time
 * assertion there guarantees every name below is accounted for.
 */
export const EVENT_NAME = {
  twinntGetLocale: "twinnt-get-locale",
  twinnyAcceptSolution: "twinny-accept-solution",
  twinnyAgentRegistry: "twinny-agent-registry",
  twinnyPauseGeneration: "twinny-pause-generation",
  twinnyPromptInstructions: "twinny-prompt-instructions",
  twinnyAddMessage: "twinny-add-message",
  twinnyChatMessage: "twinny-chat-message",
  twinnyCompilePrompt: "twinny-compile-prompt",
  twinnyCancelPromptCompile: "twinny-cancel-prompt-compile",
  twinnyClickSuggestion: "twinny-click-suggestion",
  twinnyComposerSuggest: "twinny-composer-suggest",
  twinnyConfigValueChanged: "twinny-config-value-changed",
  twinnyEditDefaultTemplates: "twinny-edit-default-templates",
  twinnyFileListRequest: "twinny-file-list-request",
  twinnyGetConfigValue: "twinny-get-config-value",
  twinnyGetContextItems: "twinny-get-context-items",
  twinnyGetContextWindow: "twinny-get-context-window",
  twinnyGetContextUsage: "twinny-get-context-usage",
  twinnyGetGitChanges: "twinny-get-git-changes",
  /** The read-only Git status for this project: what is in force and where it came from. No credential value, and never the attribution opt-out. */
  twinnyGitStatus: "twinny-git-status",
  twinnyGetModels: "twinny-get-models",
  twinnyGetWorkspaceContext: "twinny-workspace-context",
  twinnyGlobalContext: "twinny-global-context",
  twinnyHideBackButton: "twinny-hide-back-button",
  twinnyListTemplates: "twinny-list-templates",
  twinnyNewConversation: "twinny-new-conversation",
  twinnyNewDocument: "twinny-new-document",
  twinnyNotification: "twinny-notification",
  twinnyOnCompletion: "twinny-on-completion",
  twinnyOnLoading: "twinny-on-loading",
  twinnyInferenceProgress: "twinny-inference-progress",
  twinnyOnReasoning: "twinny-on-reasoning",
  twinnyOpenFile: "twinny-open-file",
  twinnyOpenProviders: "twinny-open-providers",
  twinnyRemoveContextItem: "twinny-remove-context-item",
  twinnyRunInTerminal: "twinny-run-in-terminal",
  twinnyInsertAtCursor: "twinny-insert-at-cursor",
  twinnyExportConversation: "twinny-export-conversation",
  twinnyExportEntireChat: "twinny-export-entire-chat",
  twinnyEntireChatExport: "twinny-entire-chat-export",
  twinnyReplySteps: "twinny-reply-steps",
  twinnyShowShortcuts: "twinny-show-shortcuts",
  twinnySendLanguage: "twinny-send-language",
  twinnySendLoader: "twinny-send-loader",
  twinnySendTheme: "twinny-send-theme",
  twinnySessionContext: "twinny-session-context",
  twinnySetConfigValue: "twinny-set-config-value",
  twinnySetGlobalContext: "twinny-set-global-context",
  twinnySetLocale: "twinny-set-locale",
  twinnySetSessionContext: "twinny-set-session-context",
  twinnySetTab: "twinny-set-tab",
  twinnySetWorkspaceContext: "twinny-set-workspace-context",
  twinnySidebarReady: "twinny-sidebar-ready",
  twinnyUiLabReady: "twinny-ui-lab-ready",
  twinnyUiLabGetHistory: "twinny-ui-lab-get-history",
  twinnyUiLabGetHistoryConversation: "twinny-ui-lab-get-history-conversation",
  twinnyUiLabGetReplayFixtures: "twinny-ui-lab-get-replay-fixtures",
  twinnyUiLabGetReplayFixture: "twinny-ui-lab-get-replay-fixture",
  twinnyUiLabGetUnfiltered: "twinny-ui-lab-get-unfiltered",
  twinnyUiLabSetObservationFilter: "twinny-ui-lab-set-observation-filter",
  twinnyUiLabGetObservationMetrics: "twinny-ui-lab-get-observation-metrics",
  twinnyUiLabExportRecording: "twinny-ui-lab-export-recording",
  twinnyUiLabCopyRecording: "twinny-ui-lab-copy-recording",
  twinnyUiLabImportRecording: "twinny-ui-lab-import-recording",
  twinnyUiLabGetSyntheticScenarios: "twinny-ui-lab-get-synthetic-scenarios",
  twinnyUiLabGenerateSynthetic: "twinny-ui-lab-generate-synthetic",
  twinnyUiLabGetSyntheticFixtures: "twinny-ui-lab-get-synthetic-fixtures",
  twinnyUiLabGetSyntheticFixture: "twinny-ui-lab-get-synthetic-fixture",
  twinnyUiLabExportSynthetic: "twinny-ui-lab-export-synthetic",
  twinnyUiLabCopySynthetic: "twinny-ui-lab-copy-synthetic",
  twinnyUiLabClearSynthetic: "twinny-ui-lab-clear-synthetic",
  twinnyUiLabGetPosition: "twinny-ui-lab-get-position",
  twinnyUiLabSetPosition: "twinny-ui-lab-set-position",
  twinnyUiLabGetPresentationState: "twinny-ui-lab-get-presentation-state",
  twinnyUiLabSetPresentationState: "twinny-ui-lab-set-presentation-state",
  twinnyUiFrameworkGetSnapshot: "twinny-ui-framework-get-snapshot",
  twinnyUiFrameworkGetMetrics: "twinny-ui-framework-get-metrics",
  twinnyUiFrameworkBenchmark: "twinny-ui-framework-benchmark",
  twinnyUiFrameworkRequest: "twinny-ui-framework-request",
  twinnyUiFrameworkEvent: "twinny-ui-framework-event",
  twinnyStopGeneration: "twinny-stop-generation",
  twinnySymbolSearch: "twinny-symbol-search",
  twinnyTextSelection: "twinny-text-selection",
  twinnyToolApproval: "twinny-tool-approval",
  twinnyToolStop: "twinny-tool-stop",
  twinnySteer: "twinny-steer",
  twinnyOpenChange: "twinny-open-change",
  twinnyUndoChanges: "twinny-undo-changes",
  twinnyAcceptChanges: "twinny-accept-changes",
  twinnyOpenAgentSettings: "twinny-open-agent-settings",
  twinnyToolSteps: "twinny-tool-steps",
  twinnyToolInventory: "twinny-tool-inventory",
  twinnyUpdateContextItems: "twinny-update-context-items",
  twinnyWorkspaceSearch: "twinny-workspace-search"
} as const

export const TODO_EVENT_NAME = {
  getList: "twinny.todo.get-list",
  createItem: "twinny.todo.create-item",
  updateItem: "twinny.todo.update-item",
  completeItem: "twinny.todo.complete-item",
  renewRequirement: "twinny.todo.renew-requirement",
  changed: "twinny.todo.changed"
} as const

export const CONVERSATION_EVENT_NAME = {
  clearAllConversations: "twinny.clear-all-conversations",
  getActiveConversation: "twinny.get-active-conversation",
  getConversations: "twinny.get-conversations",
  removeConversation: "twinny.remove-conversation",
  renameConversation: "twinny.rename-conversation",
  saveConversation: "twinny.save-conversation",
  setActiveConversation: "twinny.set-active-conversation"
} as const

export const EMBEDDING_EVENT_NAME = {
  cancel: "embeddings.cancel",
  embed: "embeddings.embed",
  getStatus: "embeddings.getStatus",
  progress: "embeddings.progress",
  rebuild: "embeddings.rebuild"
} as const

export const PROVIDER_EVENT_NAME = {
  addProvider: "twinny.add-provider",
  getChatGPTPlanStatus: "twinny.get-chatgpt-plan-status",
  signInChatGPTPlan: "twinny.sign-in-chatgpt-plan",
  signOutChatGPTPlan: "twinny.sign-out-chatgpt-plan",
  getCopilotSdkStatus: "twinny.get-copilot-sdk-status",
  signInCopilotSdk: "twinny.sign-in-copilot-sdk",
  pollCopilotSdkSignIn: "twinny.poll-copilot-sdk-sign-in",
  cancelCopilotSdkSignIn: "twinny.cancel-copilot-sdk-sign-in",
  installCopilotSdk: "twinny.install-copilot-sdk",
  updateCopilotSdk: "twinny.update-copilot-sdk",
  uninstallCopilotSdk: "twinny.uninstall-copilot-sdk",
  respondCopilotSdkConsent: "twinny.respond-copilot-sdk-consent",
  previewTeam: "twinny.preview-team",
  applyTeam: "twinny.apply-team",
  cancelTeam: "twinny.cancel-team",
  getTeamPolicy: "twinny.get-team-policy",
  leaveTeam: "twinny.leave-team",
  startTeamSignIn: "twinny.start-team-sign-in",
  pollTeamSignIn: "twinny.poll-team-sign-in",
  openTeam: "twinny.open-team",
  takeTeamOpen: "twinny.take-team-open",
  copyProvider: "twinny.copy-provider",
  discoverProviders: "twinny.discover-providers",
  exportProviders: "twinny.export-providers",
  focusProviderTab: "twinny.focus-provider-tab",
  getActiveChatProvider: "twinny.get-active-provider",
  getActiveEmbeddingsProvider: "twinny.get-active-embeddings-provider",
  getActiveFimProvider: "twinny.get-active-fim-provider",
  getActiveIntentProvider: "twinny.get-active-intent-provider",
  getAllProviders: "twinny.get-providers",
  importProviders: "twinny.import-providers",
  listProviderModels: "twinny.list-provider-models",
  removeProvider: "twinny.remove-provider",
  resetProvidersToDefaults: "twinny.reset-providers-to-defaults",
  setActiveChatProvider: "twinny.set-active-chat-provider",
  setActiveEmbeddingsProvider: "twinny.set-active-embeddings-provider",
  setActiveFimProvider: "twinny.set-active-fim-provider",
  setActiveIntentProvider: "twinny.set-active-intent-provider",
  testProvider: "twinny.test-provider",
  updateProvider: "twinny.update-provider",
  useDiscoveredServer: "twinny.use-discovered-server"
} as const

export const TEAM_SHARE_EVENT_NAME = {
  get: "twinny.get-team-share",
  start: "twinny.start-team-share",
  stop: "twinny.stop-team-share",
  setBackend: "twinny.set-team-share-backend",
  discover: "twinny.discover-team-share-backends"
} as const

export const TEAM_PLUGINS_EVENT_NAME = {
  get: "twinny.get-team-plugins",
  open: "twinny.open-team-plugins"
} as const

export const P2P_EVENT_NAME = {
  getDevices: "p2p.getDevices",
  pairDevice: "p2p.pairDevice",
  refreshDevice: "p2p.refreshDevice",
  removeDevice: "p2p.removeDevice",
  getHost: "p2p.getHost",
  startHost: "p2p.startHost",
  stopHost: "p2p.stopHost",
  newPairingCode: "p2p.newPairingCode",
  removeTrustedPeer: "p2p.removeTrustedPeer"
} as const

export const GITHUB_EVENT_NAME = {
  getPullRequests: "github.getPullRequests",
  getPullRequestReview: "github.getPullRequestReview"
} as const

export const REVIEW_EVENT_NAME = {
  getLocalStatus: "review.getLocalStatus",
  reviewLocal: "review.reviewLocal"
} as const
