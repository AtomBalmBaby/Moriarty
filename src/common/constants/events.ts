/**
 * Channel names for the extension <-> webview protocol.
 *
 * These are just the *names*. The payload each name carries is declared once,
 * for both sides, in `src/common/messaging/protocol.ts` — and a compile-time
 * assertion there guarantees every name below is accounted for.
 */
export const EVENT_NAME = {
  moriartyGetLocale: "moriarty-get-locale",
  moriartyAcceptSolution: "moriarty-accept-solution",
  moriartyAgentRegistry: "moriarty-agent-registry",
  moriartyPauseGeneration: "moriarty-pause-generation",
  moriartyPromptInstructions: "moriarty-prompt-instructions",
  moriartyAddMessage: "moriarty-add-message",
  moriartyChatMessage: "moriarty-chat-message",
  moriartyCompilePrompt: "moriarty-compile-prompt",
  moriartyCancelPromptCompile: "moriarty-cancel-prompt-compile",
  moriartyClickSuggestion: "moriarty-click-suggestion",
  moriartyComposerSuggest: "moriarty-composer-suggest",
  moriartyConfigValueChanged: "moriarty-config-value-changed",
  moriartyEditDefaultTemplates: "moriarty-edit-default-templates",
  moriartyFileListRequest: "moriarty-file-list-request",
  moriartyGetConfigValue: "moriarty-get-config-value",
  moriartyGetContextItems: "moriarty-get-context-items",
  moriartyGetContextWindow: "moriarty-get-context-window",
  moriartyGetContextUsage: "moriarty-get-context-usage",
  moriartyGetGitChanges: "moriarty-get-git-changes",
  /** The read-only Git status for this project: what is in force and where it came from. No credential value, and never the attribution opt-out. */
  moriartyGitStatus: "moriarty-git-status",
  moriartyGetModels: "moriarty-get-models",
  moriartyGetWorkspaceContext: "moriarty-workspace-context",
  moriartyGlobalContext: "moriarty-global-context",
  moriartyHideBackButton: "moriarty-hide-back-button",
  moriartyListTemplates: "moriarty-list-templates",
  moriartyNewConversation: "moriarty-new-conversation",
  moriartyNewDocument: "moriarty-new-document",
  moriartyNotification: "moriarty-notification",
  moriartyOnCompletion: "moriarty-on-completion",
  moriartyOnLoading: "moriarty-on-loading",
  moriartyInferenceProgress: "moriarty-inference-progress",
  moriartyOnReasoning: "moriarty-on-reasoning",
  moriartyOpenFile: "moriarty-open-file",
  moriartyOpenProviders: "moriarty-open-providers",
  moriartyRemoveContextItem: "moriarty-remove-context-item",
  moriartyRunInTerminal: "moriarty-run-in-terminal",
  moriartyInsertAtCursor: "moriarty-insert-at-cursor",
  moriartyExportConversation: "moriarty-export-conversation",
  moriartyExportEntireChat: "moriarty-export-entire-chat",
  moriartyEntireChatExport: "moriarty-entire-chat-export",
  moriartyReplySteps: "moriarty-reply-steps",
  moriartyShowShortcuts: "moriarty-show-shortcuts",
  moriartySendLanguage: "moriarty-send-language",
  moriartySendLoader: "moriarty-send-loader",
  moriartySendTheme: "moriarty-send-theme",
  moriartySessionContext: "moriarty-session-context",
  moriartySetConfigValue: "moriarty-set-config-value",
  moriartySetGlobalContext: "moriarty-set-global-context",
  moriartySetLocale: "moriarty-set-locale",
  moriartySetSessionContext: "moriarty-set-session-context",
  moriartySetTab: "moriarty-set-tab",
  moriartySetWorkspaceContext: "moriarty-set-workspace-context",
  moriartySidebarReady: "moriarty-sidebar-ready",
  moriartyUiLabReady: "moriarty-ui-lab-ready",
  moriartyUiLabGetHistory: "moriarty-ui-lab-get-history",
  moriartyUiLabGetHistoryConversation: "moriarty-ui-lab-get-history-conversation",
  moriartyUiLabGetReplayFixtures: "moriarty-ui-lab-get-replay-fixtures",
  moriartyUiLabGetReplayFixture: "moriarty-ui-lab-get-replay-fixture",
  moriartyUiLabGetUnfiltered: "moriarty-ui-lab-get-unfiltered",
  moriartyUiLabSetObservationFilter: "moriarty-ui-lab-set-observation-filter",
  moriartyUiLabGetObservationMetrics: "moriarty-ui-lab-get-observation-metrics",
  moriartyUiLabExportRecording: "moriarty-ui-lab-export-recording",
  moriartyUiLabCopyRecording: "moriarty-ui-lab-copy-recording",
  moriartyUiLabImportRecording: "moriarty-ui-lab-import-recording",
  moriartyUiLabGetSyntheticScenarios: "moriarty-ui-lab-get-synthetic-scenarios",
  moriartyUiLabGenerateSynthetic: "moriarty-ui-lab-generate-synthetic",
  moriartyUiLabGetSyntheticFixtures: "moriarty-ui-lab-get-synthetic-fixtures",
  moriartyUiLabGetSyntheticFixture: "moriarty-ui-lab-get-synthetic-fixture",
  moriartyUiLabExportSynthetic: "moriarty-ui-lab-export-synthetic",
  moriartyUiLabCopySynthetic: "moriarty-ui-lab-copy-synthetic",
  moriartyUiLabClearSynthetic: "moriarty-ui-lab-clear-synthetic",
  moriartyUiLabGetPosition: "moriarty-ui-lab-get-position",
  moriartyUiLabSetPosition: "moriarty-ui-lab-set-position",
  moriartyUiLabGetPresentationState: "moriarty-ui-lab-get-presentation-state",
  moriartyUiLabSetPresentationState: "moriarty-ui-lab-set-presentation-state",
  moriartyUiFrameworkGetSnapshot: "moriarty-ui-framework-get-snapshot",
  moriartyUiFrameworkGetMetrics: "moriarty-ui-framework-get-metrics",
  moriartyUiFrameworkBenchmark: "moriarty-ui-framework-benchmark",
  moriartyUiFrameworkRequest: "moriarty-ui-framework-request",
  moriartyUiFrameworkEvent: "moriarty-ui-framework-event",
  moriartyStopGeneration: "moriarty-stop-generation",
  moriartySymbolSearch: "moriarty-symbol-search",
  moriartyTextSelection: "moriarty-text-selection",
  moriartyToolApproval: "moriarty-tool-approval",
  moriartyToolStop: "moriarty-tool-stop",
  moriartySteer: "moriarty-steer",
  moriartyOpenChange: "moriarty-open-change",
  moriartyUndoChanges: "moriarty-undo-changes",
  moriartyAcceptChanges: "moriarty-accept-changes",
  moriartyOpenAgentSettings: "moriarty-open-agent-settings",
  moriartyToolSteps: "moriarty-tool-steps",
  moriartyToolInventory: "moriarty-tool-inventory",
  moriartyUpdateContextItems: "moriarty-update-context-items",
  moriartyWorkspaceSearch: "moriarty-workspace-search"
} as const

export const TODO_EVENT_NAME = {
  getList: "moriarty.todo.get-list",
  createItem: "moriarty.todo.create-item",
  updateItem: "moriarty.todo.update-item",
  completeItem: "moriarty.todo.complete-item",
  renewRequirement: "moriarty.todo.renew-requirement",
  changed: "moriarty.todo.changed"
} as const

export const CONVERSATION_EVENT_NAME = {
  clearAllConversations: "moriarty.clear-all-conversations",
  getActiveConversation: "moriarty.get-active-conversation",
  getConversations: "moriarty.get-conversations",
  removeConversation: "moriarty.remove-conversation",
  renameConversation: "moriarty.rename-conversation",
  saveConversation: "moriarty.save-conversation",
  setActiveConversation: "moriarty.set-active-conversation"
} as const

export const EMBEDDING_EVENT_NAME = {
  cancel: "embeddings.cancel",
  embed: "embeddings.embed",
  getStatus: "embeddings.getStatus",
  progress: "embeddings.progress",
  rebuild: "embeddings.rebuild"
} as const

export const PROVIDER_EVENT_NAME = {
  addProvider: "moriarty.add-provider",
  getChatGPTPlanStatus: "moriarty.get-chatgpt-plan-status",
  signInChatGPTPlan: "moriarty.sign-in-chatgpt-plan",
  signOutChatGPTPlan: "moriarty.sign-out-chatgpt-plan",
  getCopilotSdkStatus: "moriarty.get-copilot-sdk-status",
  signInCopilotSdk: "moriarty.sign-in-copilot-sdk",
  pollCopilotSdkSignIn: "moriarty.poll-copilot-sdk-sign-in",
  cancelCopilotSdkSignIn: "moriarty.cancel-copilot-sdk-sign-in",
  installCopilotSdk: "moriarty.install-copilot-sdk",
  updateCopilotSdk: "moriarty.update-copilot-sdk",
  uninstallCopilotSdk: "moriarty.uninstall-copilot-sdk",
  respondCopilotSdkConsent: "moriarty.respond-copilot-sdk-consent",
  previewTeam: "moriarty.preview-team",
  applyTeam: "moriarty.apply-team",
  cancelTeam: "moriarty.cancel-team",
  getTeamPolicy: "moriarty.get-team-policy",
  leaveTeam: "moriarty.leave-team",
  startTeamSignIn: "moriarty.start-team-sign-in",
  pollTeamSignIn: "moriarty.poll-team-sign-in",
  openTeam: "moriarty.open-team",
  takeTeamOpen: "moriarty.take-team-open",
  copyProvider: "moriarty.copy-provider",
  discoverProviders: "moriarty.discover-providers",
  exportProviders: "moriarty.export-providers",
  focusProviderTab: "moriarty.focus-provider-tab",
  getActiveChatProvider: "moriarty.get-active-provider",
  getActiveEmbeddingsProvider: "moriarty.get-active-embeddings-provider",
  getActiveFimProvider: "moriarty.get-active-fim-provider",
  getActiveIntentProvider: "moriarty.get-active-intent-provider",
  getAllProviders: "moriarty.get-providers",
  importProviders: "moriarty.import-providers",
  listProviderModels: "moriarty.list-provider-models",
  removeProvider: "moriarty.remove-provider",
  resetProvidersToDefaults: "moriarty.reset-providers-to-defaults",
  setActiveChatProvider: "moriarty.set-active-chat-provider",
  setActiveEmbeddingsProvider: "moriarty.set-active-embeddings-provider",
  setActiveFimProvider: "moriarty.set-active-fim-provider",
  setActiveIntentProvider: "moriarty.set-active-intent-provider",
  testProvider: "moriarty.test-provider",
  updateProvider: "moriarty.update-provider",
  useDiscoveredServer: "moriarty.use-discovered-server"
} as const

export const TEAM_SHARE_EVENT_NAME = {
  get: "moriarty.get-team-share",
  start: "moriarty.start-team-share",
  stop: "moriarty.stop-team-share",
  setBackend: "moriarty.set-team-share-backend",
  discover: "moriarty.discover-team-share-backends"
} as const

export const TEAM_PLUGINS_EVENT_NAME = {
  get: "moriarty.get-team-plugins",
  open: "moriarty.open-team-plugins"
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
