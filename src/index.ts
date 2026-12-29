import { existsSync, mkdirSync } from "node:fs"
import * as os from "os"
import * as path from "path"
import { v4 as uuidv4 } from "uuid"
import {
  commands,
  ExtensionContext,
  languages,
  StatusBarAlignment,
  window,
  workspace
} from "vscode"
import * as vscode from "vscode"

import {
  ACTIVE_CHAT_PROVIDER_STORAGE_KEY,
  ACTIVE_EMBEDDINGS_PROVIDER_STORAGE_KEY,
  ACTIVE_FIM_PROVIDER_STORAGE_KEY,
  EVENT_NAME,
  EXTENSION_CONTEXT_NAME,
  EXTENSION_NAME,
  GLOBAL_STORAGE_KEY,
  MORIARTY_COMMAND_NAME,
  WEBUI_TABS
} from "./common/constants"
import { messageOf, stackOf } from "./common/errors"
import { formatMs, logger } from "./common/logger"
import type { EntireChatAction } from "./common/messaging/protocol"
import { getLineBreakCount } from "./common/text"
import { ContextItem, SelectionContextItem } from "./common/types"
import { BootstrapService, bootstrapEnabled, getBootstrapRuntime, setBootstrapRuntime } from "./extension/bootstrap/service"
import { getActiveConversationHistory } from "./extension/chat/conversation-history"
import { ChatGPTPlanSession } from "./extension/chatgpt-plan/session"
import { FileInteractionCache } from "./extension/completion/file-interaction"
import { CompletionProvider } from "./extension/completion/provider"
import { setContext } from "./extension/context"
import { InlineEditCodeActionProvider } from "./extension/edit/code-actions"
import { InlineEditCodeLensProvider } from "./extension/edit/code-lens"
import { EditOperationRecoveryHost } from "./extension/edit/operation-recovery"
import {
  ChatEditMode,
  FileEditProposal,
  InlineEditArgs,
  InlineEditService
} from "./extension/edit/service"
import { WorkspaceIndex } from "./extension/embeddings"
import { GenerationTracker } from "./extension/generations"
import { setChatGPTPlanAccessFactory } from "./extension/inference/adapters/chatgpt-plan"
import { P2pRuntime } from "./extension/p2p/runtime"
import { RemoteCredentials } from "./extension/providers/credentials"
import {
  applyDevelopmentProviders,
  isDevelopmentHost
} from "./extension/providers/dev-bootstrap"
import { providerUrl } from "./extension/providers/errors"
import { MoriartyProvider } from "./extension/providers/manager"
import { TeamPolicyStore } from "./extension/providers/policy"
import { setUpProvidersOnFirstRun } from "./extension/providers/setup"
import { ProviderStore } from "./extension/providers/store"
import { teamSession } from "./extension/providers/team"
import { generateCommitMessage } from "./extension/review/commit-message"
import { SessionManager } from "./extension/session-manager"
import { migrateIntentSettings } from "./extension/settings-migration"
import { MoriartyStatusBar } from "./extension/status-bar"
import { TeamPlugins } from "./extension/team/plugins-page"
import { TeamShare } from "./extension/team/share"
import { TemplateProvider } from "./extension/templates/provider"
import { terminalHistory } from "./extension/terminal"
import { runDescribedCommand } from "./extension/terminal/command"
import { fixTerminalError } from "./extension/terminal/fix"
import { currentProjectTodoStorage } from "./extension/todos/project-storage"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, PROJECT_FINGERPRINT, TodoRepository } from "./extension/todos/repository"
import { closeTodoDatabases, prepareProjectTodoStorage } from "./extension/todos/sqlite"
import { ContentHashAlgorithm, isContentHashAlgorithm, setContentHashAlgorithmProvider } from "./extension/tools/fingerprint"
import { UiFrameworkAgentBench } from "./extension/ui-framework/agent-bench"
import { uiFrameworkPipeline } from "./extension/ui-framework/pipeline-hub"
import { defaultSessionJournalDirectory, WidgetZeroSessionJournal } from "./extension/ui-framework/session-journal"
import { UiFrameworkWidgetRegistry } from "./extension/ui-framework/widget-registry"
import { UiFrameworkWidgetRuntime } from "./extension/ui-framework/widget-runtime"
import { delayExecution } from "./extension/utils"
import { shouldAutoloadMoriartyUiLab, UiLabProvider } from "./extension/webview/lab"
import { applyMoriartyCanvasLocations, MORIARTY_ALICE_URL_SETTING, MoriartyCanvasProvider, refreshAliceInterface } from "./extension/webview/canvas"
import { NativeEngineDiagnosticHost } from "./extension/native-engine/native-engine-host"
import {
  readManagedEngineProviderCatalog,
  resolveManagedEngineProviderConfiguration
} from "./extension/native-engine/provider-configuration"
import { readNativeEngineSettings } from "./extension/native-engine/engine-settings"
import { ExtensionToolBridge } from "./extension/native-engine/tool-bridge"
import { bindBootstrapHandlers } from "./extension/bootstrap/tool"
import { bindBrowserHandlers } from "./extension/browser/tool"
import { hostHasBrowserCapability, vscodeBrowserHost } from "./extension/browser/host-vscode"
import { NativeBrowserAdapter } from "./extension/browser/adapter"
import { initializeProductionCapabilityProvider } from "./extension/native-engine/capability-provider"
import { RemoteExecutionAuthorizationStore } from "./extension/native-engine/execution-authorization"
import { moriartyHierarchy } from "./extension/hierarchical/registry"
import { FullScreenProvider } from "./extension/webview/panel"
import { SidebarProvider } from "./extension/webview/sidebar"
import { WorkspaceIntelligenceIndex } from "./extension/workspace-index"


let widgetZeroJournal: WidgetZeroSessionJournal | undefined
/**
 * The editor commands whose answer is prose rather than code: these go
 * to the chat.
 */
const TEMPLATE_COMMANDS: Record<string, string> = {
  [MORIARTY_COMMAND_NAME.explain]: "explain"
}

/** The editor commands that rewrite the selection in place, via inline edit. */
const EDIT_COMMANDS: Record<string, string> = {
  [MORIARTY_COMMAND_NAME.refactor]:
    "Refactor this code to improve readability and efficiency without changing its behaviour.",
  [MORIARTY_COMMAND_NAME.addTypes]:
    "Add precise type annotations, keeping the logic unchanged.",
  [MORIARTY_COMMAND_NAME.generateDocs]:
    "Add documentation comments in the standard format for this language (JSDoc, docstrings, etc.). Keep the code itself unchanged."
}

/** Clicking the idle status bar item: the most-used toggles, one click away. */
async function showStatusBarMenu(statusBar: MoriartyStatusBar, index: WorkspaceIntelligenceIndex) 
{
  const config = workspace.getConfiguration("moriarty")
  const autoSuggest = config.get<boolean>("autoSuggestEnabled", true)
  const state = index.snapshot
  const items = [
    {
      label: `$(database) Workspace index: ${state.status}`,
      description: `${state.filesIndexed}/${state.filesDiscovered} files · ${state.symbolsIndexed} symbols · ${state.filesSkipped} skipped · ${state.filesFailed} failed`,
      action: "indexDetails"
    },
    {
      label: "$(search) Search workspace",
      description: "Find paths, symbols, and source contents",
      action: "search"
    },
    {
      label: "$(refresh) Rebuild workspace index",
      description: "Rescan workspace files and refresh symbols",
      action: "rebuild"
    },
    {
      label: state.status === "paused" ? "$(play) Resume indexing" : "$(debug-pause) Pause indexing",
      description: "Control automatic background synchronization",
      action: "pause"
    },
    {
      label: autoSuggest
        ? "$(circle-slash) Pause auto-suggest"
        : "$(play) Resume auto-suggest",
      description: autoSuggest
        ? "Completions only when triggered with Alt+\\"
        : "Suggest completions as you type",
      action: "toggle"
    },
    { label: "$(comment-discussion) Open chat", action: "chat" },
    { label: "$(robot) Manage providers", action: "providers" },
    { label: "$(gear) Settings", action: "settings" },
    { label: "$(output) Show logs", description: "Requests, timings and errors in the Output panel", action: "logs" }
  ]
  const picked = await window.showQuickPick(items, { title: "Moriarty", placeHolder: "Index status, search, or Moriarty options" })
  switch (picked?.action) 
{
    case "indexDetails": {
      const current = index.snapshot
      const details = [
        `Status: ${current.status}`,
        `Files: ${current.filesIndexed} indexed, ${current.filesPending} pending, ${current.filesSkipped} skipped, ${current.filesFailed} failed of ${current.filesDiscovered} discovered`,
        `Symbols: ${current.symbolsIndexed} · language-service provider calls: ${current.symbolProviderCalls}`,
        `Files: ${current.filesDiscovered} discovered · ${current.filesPending} pending · ${current.activeWorkers} active workers · queue ${current.queueDepth}`,
        `Index duration: ${current.currentIndexDurationMs ?? current.lastIndexDurationMs ?? "not recorded"} ms`,
        `Storage: ${current.storageBytes} bytes · SQLite page-cache cap: ${current.sqliteCacheLimitBytes} bytes${current.fts5 ? " · FTS5 enabled" : " · literal search fallback"}`,
        `Active source payload: ${current.activeSourceBytes} bytes · peak: ${current.peakSourceBytes} bytes (source payload only, not total extension memory)`,
        `Last completed synchronization: ${current.lastSynchronized ?? "never"}`,
        ...(current.error ? [`Error: ${current.error}`] : [])
      ].join("\n")
      await window.showInformationMessage(details, { modal: true })
      break
    }
    case "search": {
      const query = await window.showInputBox({ prompt: "Search workspace paths, symbols, and source", placeHolder: "read_file, WorkspaceTools, or foo.bar" })
      if (!query?.trim()) break
      const result = await index.search({ query: query.trim(), mode: "auto", limit: 50 })
      if (!result.results.length) 
{
        await window.showInformationMessage(`No workspace results for '${query}'.`)
        break
      }
      const selected = await window.showQuickPick(result.results.map((hit) => ({
        label: `${hit.path}${hit.line ? `:${hit.line}${hit.column ? `:${hit.column}` : ""}` : ""}`,
        description: `${hit.category}${hit.symbol ? ` · ${hit.kind ?? "symbol"} ${hit.symbol}` : ""} · ${hit.source}`,
        detail: hit.preview,
        hit
      })), { title: `Workspace search: ${query}`, matchOnDescription: true, matchOnDetail: true })
      if (selected) await index.openHit(selected.hit)
      break
    }
    case "rebuild":
      await index.rebuild()
      break
    case "pause":
      if (state.status === "paused") await index.resume()
      else await index.pause()
      break
    case "toggle":
      await config.update("autoSuggestEnabled", !autoSuggest, vscode.ConfigurationTarget.Global)
      statusBar.refresh()
      break
    case "chat":
      await commands.executeCommand(MORIARTY_COMMAND_NAME.focusSidebar)
      await commands.executeCommand(MORIARTY_COMMAND_NAME.openChat)
      break
    case "providers":
      await commands.executeCommand(MORIARTY_COMMAND_NAME.focusSidebar)
      await commands.executeCommand(MORIARTY_COMMAND_NAME.manageProviders)
      break
    case "settings":
      await commands.executeCommand(MORIARTY_COMMAND_NAME.settings)
      break
    case "logs":
      logger.show()
      break
  }
}

/** `codellama:7b-code via Ollama at http://localhost:11434/api/generate`. */
const describeProvider = (provider: MoriartyProvider | undefined) =>
  provider
    ? `${provider.modelName} via ${provider.label} at ${providerUrl(provider) || "(no address)"}`
    : "none"

/** What a bug report needs first: version, editor, and which models are wired up. */
declare const __MORIARTY_BUILD_REVISION__: string | undefined

const logStartup = (context: ExtensionContext, startedAt: number) => 
{
  const version = context.extension.packageJSON.version
  const read = (key: string) => context.globalState.get<MoriartyProvider>(key)
  logger.info(
    `Moriarty ${version} ready in ${formatMs(Date.now() - startedAt)} · ` +
      `VS Code ${vscode.version} · ${os.platform()} ${os.release()} · build=${typeof __MORIARTY_BUILD_REVISION__ === "string" ? __MORIARTY_BUILD_REVISION__.slice(0, 12) : "unknown"}`
  )
  logger.info(`  extension:   ${context.extensionPath} · mode=${context.extensionMode} · entry=${context.extension.packageJSON.main}`)
  logger.info(`  completions: ${describeProvider(read(ACTIVE_FIM_PROVIDER_STORAGE_KEY))}`)
  logger.info(`  chat:        ${describeProvider(read(ACTIVE_CHAT_PROVIDER_STORAGE_KEY))}`)
  logger.info(`  embeddings:  ${describeProvider(read(ACTIVE_EMBEDDINGS_PROVIDER_STORAGE_KEY))}`)
}

export async function activate(context: ExtensionContext) 
{
  logger.info(`Moriarty activation entered · entry=${context.extension.packageJSON.main ?? "unknown"} · mode=${context.extensionMode}`)
  try 
{
    await activateInner(context)
    logger.info("Moriarty activation completed")
  }
 catch (error) 
{
    logger.error("Moriarty activation failed:\n" + stackOf(error))
    throw error
  }
}

async function activateInner(context: ExtensionContext) 
{
  setContentHashAlgorithmProvider(() => 
{
    const algorithm = workspace.getConfiguration("moriarty").get<ContentHashAlgorithm>("contentHash.algorithm", "xxh64")
    if (!isContentHashAlgorithm(algorithm)) 
{
      throw new Error(`Unsupported moriarty.contentHash.algorithm setting: ${algorithm}`)
    }
    return algorithm
  })
  setContext(context)
  const configuredJournalDirectory = workspace.getConfiguration("moriarty").get<string>("sessionJournal.directory", "").trim()
  const journalDirectory = configuredJournalDirectory
    ? (configuredJournalDirectory.startsWith("~")
      ? path.join(os.homedir(), configuredJournalDirectory.slice(1))
      : configuredJournalDirectory)
    : defaultSessionJournalDirectory(context.globalStorageUri.fsPath)
  widgetZeroJournal = new WidgetZeroSessionJournal(uiFrameworkPipeline, {
    databaseDirectory: journalDirectory,
    workSessionId: "moriarty-live-session"
  })
  const agentBenchRegistry = new UiFrameworkWidgetRegistry()
  agentBenchRegistry.registerInstance({ id: "moriarty-agent-bench", typeId: "widget-one", workSessionId: "moriarty-live-session", parameters: {} })
  const agentBenchRuntime = new UiFrameworkWidgetRuntime(widgetZeroJournal, agentBenchRegistry)
  const agentBench = new UiFrameworkAgentBench(widgetZeroJournal, agentBenchRuntime)
  context.subscriptions.push(widgetZeroJournal)

  // Bootstrap: the extension-lifecycle runtime for this host. The running hash is
  // computed once here, at activation, and retained for the lifetime of the host.
  setBootstrapRuntime(new BootstrapService({
    extensionPath: context.extensionPath,
    extensionId: context.extension.id,
    state: {
      get: <T>(key: string): T | undefined => context.globalState.get<T>(key),
      update: async (key: string, value: unknown): Promise<void> => { await context.globalState.update(key, value) }
    },
    // The editor registers `workbench.extensions.installExtension`, which accepts an
    // extension id or a VSIX Uri; `extensions.installVSIX` is not a command in this host.
    installVsix: async (pathname) => { await commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(pathname)) },
    reloadWindow: async () => { await commands.executeCommand("workbench.action.reloadWindow") },
    // The accumulated conversation is persisted through the established save routine before
    // the reload command runs, so activity gathered since the last user message survives the reload.
    persistBeforeReload: async () => { await getActiveConversationHistory()?.persistBeforeReload() }
  }))
  void getBootstrapRuntime()?.runningHash.catch((error) => logger.warn(`Bootstrap running hash failed: ${messageOf(error)}`))
  void migrateIntentSettings().catch((error) => logger.warn("Intent settings migration failed: " + messageOf(error)))
  const store = new ProviderStore(context)
  try 
{
    await applyDevelopmentProviders(context, store)
    if (isDevelopmentHost(context)) 
{
      const activeChat = store.getActive("chat")
      if (!activeChat) 
{
        const message =
          "Moriarty development bootstrap did not select a chat provider. Check MORIARTY_DEV_PROVIDERS_FILE and the provider JSON."
        logger.error(message)
      }
 else 
{
        logger.info(
          `Development bootstrap selected chat provider ${activeChat.label} (${activeChat.provider}) at ${activeChat.apiHostname}:${activeChat.apiPort ?? "?"}${activeChat.apiPath ?? ""}`
        )
      }
    }
  }
 catch (error) 
{
    logger.error(
      `Moriarty development provider bootstrap failed: ${messageOf(error)}`
    )
  }
  const chatGPTPlan = ChatGPTPlanSession.shared(context)
  setChatGPTPlanAccessFactory(() => chatGPTPlan)
  context.subscriptions.push({
    dispose: () => setChatGPTPlanAccessFactory(undefined)
  })
  // Every model request runs on the tracker: the spinner, the stop
  // keybinding and the stop command all read it.
  const generations = new GenerationTracker()
  const workspaceSearchIndex = new WorkspaceIntelligenceIndex(async () => prepareProjectTodoStorage(currentProjectTodoStorage()))
  context.subscriptions.push(workspaceSearchIndex)
  // The index used to keep its own global database; that file is left in place, unused and deletable.
  const legacyIndexDatabase = path.join(context.globalStorageUri.fsPath, "workspace-index.sqlite")
  if (existsSync(legacyIndexDatabase)) logger.info(`${legacyIndexDatabase} is no longer used by the workspace index and can be deleted`)
  void workspaceSearchIndex.start().catch((error) => logger.error("Workspace index initialization failed: " + messageOf(error)))
  context.subscriptions.push(
    generations.onDidChange(({ stoppable }) => 
{
      void commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyGeneratingText,
        stoppable
      )
    })
  )
  // The native status item is constructed after the host so it has one authoritative state source.

  const startedAt = Date.now()
  const templateDir = path.join(os.homedir(), ".moriarty/templates") as string
  const templateProvider = new TemplateProvider(templateDir)
  const fileInteractionCache = new FileInteractionCache()
  const sessionManager = new SessionManager()

  // Paired GPU machines. The gateway must be up before any provider is read,
  // since a P2P provider's address is the gateway's.
  const p2p = new P2pRuntime(context)
  await p2p.start()

  // Gateway tokens live in secret storage; requests read them from memory.
  const credentials = new RemoteCredentials(context)
  await credentials.load(Object.values(await store.getProviders()))
  context.subscriptions.push(credentials)

  // Nothing configured yet: use whichever local server is running, or say
  // so. Runs in the background; the sidebar waits on it before listing.
  const providerSetup = setUpProvidersOnFirstRun(context, store)

  // This computer as part of the team's pool, when the developer switched
  // it on. Resumes after the team connection's key is loaded.
  const currentTeam = () => teamSession(new ProviderStore(context), credentials, new TeamPolicyStore(context.globalState))
  const teamShare = new TeamShare(context, currentTeam)
  void teamShare.autoStart()
  // What the team's gateway page holds for this developer, and a way in without their key.
  const teamPlugins = new TeamPlugins(context, currentTeam)
  context.subscriptions.push(teamPlugins)

  const fullScreenProvider = new FullScreenProvider(
    context,
    templateDir,
    generations,
    p2p,
    teamShare,
    teamPlugins,
    workspaceSearchIndex
  )
  const uiLabProvider = new UiLabProvider(context, agentBench)
  if (shouldAutoloadMoriartyUiLab()) 
{
    void Promise.resolve().then(() => uiLabProvider.createOrShow())
  }

  const workspaceIndex = await WorkspaceIndex.open(context)
  if (workspaceIndex) context.subscriptions.push(workspaceIndex)
  const sidebarProvider = new SidebarProvider(
    generations,
    context,
    templateDir,
    workspaceIndex,
    sessionManager,
    p2p,
    teamShare,
    teamPlugins,
    workspaceSearchIndex
  )
  // Native engine host. Diagnostics are delivered over the universal communication
  // protocol through TCP, not through standard output. The engine process lifecycle, the
  // TCP connection lifecycle, protocol participant readiness, the extension lifecycle and
  // the dashboard lifecycle are distinct: closing a dashboard or removing a diagnostic
  // widget never terminates the engine, and the start/stop commands own the process.
  //
  // The endpoint is configurable through the existing configuration mechanism and defaults
  // to loopback on Moriarty's default port. Setting manageEngine false connects to an
  // independently running engine without assuming ownership of that process, so
  // disconnecting never terminates it.
  // Native engine integration. The settings are read through the single configuration
  // authority for the namespace; the feature is opt-in during development. The endpoint
  // defaults to loopback on Moriarty's default port. Managed mode owns the engine
  // subprocess and launches its production startup with an isolated storage root under
  // this extension instance's global storage; external mode only connects to an
  // independently running engine and never terminates it.
  const nativeEngineSettings = readNativeEngineSettings(context.extensionPath)
  const exposeExtensionTools = nativeEngineSettings.exposeExtensionTools
  const nativeEngineStorageRoot = path.join(context.globalStorageUri.fsPath, "native-engine")
  mkdirSync(nativeEngineStorageRoot, { recursive: true })

  // Week52 Assignment 5 (D8) remote execution authorization. The explicitly configured
  // policy is read through the single configuration authority, and the grant it produces
  // is recorded through the established persistence mechanism, so the authorization is
  // persistent and observable rather than fabricated per invocation. Nothing here depends
  // on an active legacy chat session.
  const executionAuthorization = new RemoteExecutionAuthorizationStore({
    policy: () => readNativeEngineSettings(context.extensionPath).remoteExecutionAuthorization,
    workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",
    participant: `moriarty-extension-${process.pid}`,
    memento: {
      get: <T>(key: string): T | undefined => context.globalState.get<T>(key),
      update: async (key: string, value: unknown): Promise<void> => { await context.globalState.update(key, value) }
    }
  })

  const nativeEngineHost = new NativeEngineDiagnosticHost({
    executablePath: nativeEngineSettings.executablePath ?? undefined,
    host: nativeEngineSettings.host,
    port: nativeEngineSettings.port,
    manageProcess: nativeEngineSettings.manageEngine,
    // Mission 11.8: this participant declares its actual workspace root when it
    // connects to the engine. The engine resolves it against the established
    // project registry; an unregistered or ambiguous identity is reported
    // explicitly and never implicitly associated with another project.
    workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",
    production: true,
    storageRoot: nativeEngineStorageRoot,
    configFile: nativeEngineSettings.configFile,
    // The managed engine receives its provider configuration automatically at
    // launch, through the existing provider configuration authority; a fresh
    // resolution on every start so provider edits are picked up by the next
    // launch. External mode only connects and never spawns, so it names none.
    providerConfiguration: nativeEngineSettings.manageEngine
      ? () => resolveManagedEngineProviderConfiguration(context, nativeEngineStorageRoot)
      : undefined,
    providerCatalog: () => readManagedEngineProviderCatalog(context, nativeEngineStorageRoot),
    // Week52 Assignment 5 (D8): the configured authorization state is reported as an
    // observed fact about what the operator authorized.
    executionAuthorization,
    // Week52 Assignment 5 (D8): the bridge consults the configured remote execution
    // authorization before dispatch, so an unauthorized engine-originated invocation is
    // refused before execution with its actual reason and nothing is claimed to have run.
    // Capability availability is not weakened by this: the namespace stays declared.
    toolBridge: exposeExtensionTools
      ? new ExtensionToolBridge(moriartyHierarchy, { authorizationGate: (request) => executionAuthorization.gate(request) })
      : undefined
  })
  context.subscriptions.push(nativeEngineHost)

  // Mission 11.8 completion: production capability-provider initialization. The
  // capability declarations are established independently of the legacy chat
  // lifecycle, so the native engine can use this connected VS Code instance as a
  // capability provider without the extension ever opening, initializing or
  // submitting a prompt through the legacy chat interface. Implementations bind
  // lazily upon invocation; the single authoritative inventory is shared with the
  // existing consumers, and Bootstrap and the browser are declared only when the
  // host holds them, so an absent capability stays absent.
  if (exposeExtensionTools)
  {
    const bootstrapAvailable = bootstrapEnabled({
      get: (section, key, fallback) => workspace.getConfiguration(section).get<boolean>(key, fallback)
    })
    let browserAvailable = false
    try { browserAvailable = hostHasBrowserCapability(vscodeBrowserHost()) }
    catch { browserAvailable = false }

    const declared = initializeProductionCapabilityProvider({
      workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",
      participant: nativeEngineHost.participantIdentity(),
      executionAuthorization,
      ...(bootstrapAvailable
        ? {
            bindBootstrap: async () => {
              if (!bootstrapEnabled({ get: (section, key, fallback) => workspace.getConfiguration(section).get<boolean>(key, fallback) }))
                throw new Error("bootstrap is disabled by its availability setting")
              const runtime = getBootstrapRuntime()
              if (!runtime) throw new Error("no bootstrap runtime for this host")
              bindBootstrapHandlers(runtime, {})
            }
          }
        : {}),
      ...(browserAvailable
        ? {
            bindBrowser: async () => {
              const host = vscodeBrowserHost()
              if (!hostHasBrowserCapability(host)) throw new Error("this host exposes no native browser capability")
              bindBrowserHandlers(new NativeBrowserAdapter(host, {
                coordinateScaleFactor: () => workspace.getConfiguration("moriarty").get<number>("browser.coordinateScaleFactor", 0)
              }))
            }
          }
        : {})
    })
    logger.info(`Native engine capability provider declared at activation: ${declared.join(", ")}`)
  }


  const statusBar = new MoriartyStatusBar(
    window.createStatusBarItem(StatusBarAlignment.Right),
    context,
    generations,
    workspaceSearchIndex,
    nativeEngineHost,
    () => canvasEditorProvider.openEditor(),
    () => {
      const operational = nativeEngineHost.operational()
      void vscode.env.openExternal(vscode.Uri.parse(`http://${operational.endpoint}`))
    }
  )
  statusBar.refresh()
  context.subscriptions.push(statusBar)

  if (nativeEngineSettings.enabled && nativeEngineSettings.autoStart)
  {
    if (nativeEngineSettings.manageEngine)
    {
      if (nativeEngineHost.start()) logger.info("Native engine subprocess launched at activation.")
      else logger.warn("Native engine could not be launched at activation; the reported cause is shown in the native engine dashboard.")
    }
    else if (nativeEngineHost.connect()) logger.info("Connecting to the externally hosted native engine at activation.")
  }

  // Configuration changes are handled here: disabling stops the integration, and
  // enabling with automatic startup starts or connects when nothing is running.
  const nativeEngineConfigurationRelease = workspace.onDidChangeConfiguration((event) =>
  {
    if (!event.affectsConfiguration("moriarty.nativeEngine")) return

    const next = readNativeEngineSettings(context.extensionPath)

    if (!next.enabled)
    {
      nativeEngineHost.stop()
      return
    }

    if (next.autoStart && !nativeEngineHost.connected())
    {
      if (next.manageEngine) nativeEngineHost.start()
      else nativeEngineHost.connect()
    }
  })
  context.subscriptions.push({ dispose: () => nativeEngineConfigurationRelease.dispose() })
  // Week52 Assignment 3: workspace changes ride the existing connection lifecycle:
  // the declared root is updated and the workspace project association is
  // re-established for the current workspace. Registration remains idempotent,
  // so an already-registered workspace is reported, never duplicated.
  const workspaceFolderRelease = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    nativeEngineHost.updateWorkspaceRoot(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "")
  })
  context.subscriptions.push({ dispose: () => workspaceFolderRelease.dispose() })
  // The synthetic diagnostics demonstration is separate from the operational host:
  // it is launched on demand through its own host instance with the demonstration
  // arguments, so synthetic demonstration mode is never conflated with the
  // production startup.
  let nativeEngineDemoHost: NativeEngineDiagnosticHost | null = null
  const canvasPrimaryProvider = new MoriartyCanvasProvider(context, "primary-sidebar")
  const canvasSecondaryProvider = new MoriartyCanvasProvider(context, "secondary-sidebar")
  const canvasEditorProvider = new MoriartyCanvasProvider(context, "editor-area")
  const canvasPanelProvider = new MoriartyCanvasProvider(context, "lower-panel")
  const canvasHosts = {
    primary: canvasPrimaryProvider,
    secondary: canvasSecondaryProvider,
    editor: canvasEditorProvider,
    panel: canvasPanelProvider
  }

  const completionProvider = new CompletionProvider(
    generations,
    fileInteractionCache,
    templateProvider,
    context
  )

  const inlineEdit = new InlineEditService(context, generations)
  // After activation has settled, so loading the model does not compete with it.
  setTimeout(() => completionProvider.warmModel("startup"), 3000)

  templateProvider.init()

  const runTemplate = async (template: string) => 
{
    await commands.executeCommand(MORIARTY_COMMAND_NAME.focusSidebar)
    await sidebarProvider.waitForSidebarReady()
    sidebarProvider.streamTemplateCompletion(template)
  }

  // The chat service only exists once the sidebar has been shown.
  const requireChat = async () => 
{
    if (!sidebarProvider.chat) 
{
      await commands.executeCommand(MORIARTY_COMMAND_NAME.focusSidebar)
      await sidebarProvider.waitForSidebarReady()
    }
    return sidebarProvider.chat
  }

  const setEnabled = (enabled: boolean) =>
    workspace
      .getConfiguration("moriarty")
      .update("enabled", enabled, vscode.ConfigurationTarget.Global)

  // vscode://vandebelt.moriarty/join?url=…&code=…  (an admin's invite link)
  // vscode://vandebelt.moriarty/team?url=…          (the gateway address alone)
  // Either opens the Providers tab on Connect to team; an invite is opened
  // by the extension first, so the key never passes through the browser.
  const openTeamLink = async (uri: vscode.Uri) => 
{
    const params = new URLSearchParams(uri.query)
    const url = params.get("url")?.trim() ?? ""
    const code = params.get("code")?.trim() || undefined
    if (!url) 
{
      void window.showWarningMessage("That Moriarty link names no gateway. Ask your admin for a new invite.")
      return
    }
    await commands.executeCommand(MORIARTY_COMMAND_NAME.focusSidebar)
    await sidebarProvider.waitForSidebarReady()
    const providers = sidebarProvider.providers
    if (!providers) 
{
      logger.warn("Team link opened before the sidebar's providers were ready")
      return
    }
    const open = await providers.openTeam({ url, code })
    if (open.invite) 
{
      void window.showInformationMessage(`Welcome, ${open.invite.name}. Confirm the team's models in the Moriarty sidebar to finish connecting.`)
    }
 else if (open.error) 
{
      void window.showWarningMessage(`Moriarty could not open the invite: ${open.error}`)
    }
  }

  const exportEntireChat = async (action: EntireChatAction) => 
{
    await commands.executeCommand(MORIARTY_COMMAND_NAME.focusSidebar)
    await sidebarProvider.waitForSidebarReady()
    sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.chat)
    sidebarProvider.bridge?.emit(EVENT_NAME.moriartyExportEntireChat, action)
  }

  context.subscriptions.push(
    statusBar,
    p2p,
    teamShare,
    fileInteractionCache,
    completionProvider,
    inlineEdit,
    terminalHistory,
    window.registerUriHandler({
      handleUri: (uri) => 
{
        if (uri.path === "/join" || uri.path === "/team") 
{
          openTeamLink(uri).catch((error) => logger.error(`Team link failed: ${messageOf(error)}`))
        }
      }
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.showLogs, () => logger.show()),
    commands.registerCommand(MORIARTY_COMMAND_NAME.openTeamPlugins, () => teamPlugins.open()),
    commands.registerCommand(MORIARTY_COMMAND_NAME.terminalCommand, async () => 
{
      const chat = await requireChat()
      if (chat) await runDescribedCommand(chat, terminalHistory)
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.fixTerminalError, async () => 
{
      const chat = await requireChat()
      if (chat) await fixTerminalError(chat, terminalHistory)
    }),
    languages.registerInlineCompletionItemProvider(
      { pattern: "**" },
      completionProvider
    ),
    languages.registerCodeActionsProvider(
      { scheme: "file" },
      new InlineEditCodeActionProvider(),
      {
        providedCodeActionKinds:
          InlineEditCodeActionProvider.providedCodeActionKinds
      }
    ),
    languages.registerCodeLensProvider(
      { pattern: "**" },
      new InlineEditCodeLensProvider(inlineEdit)
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.edit, (args?: InlineEditArgs) =>
      inlineEdit.run(args)
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.acceptEdit, (hunk?: number) =>
      inlineEdit.accept(typeof hunk === "number" ? hunk : undefined)
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.rejectEdit, (hunk?: number) =>
      inlineEdit.reject(typeof hunk === "number" ? hunk : undefined)
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.applyCode, (code: string) =>
      inlineEdit.propose(String(code ?? ""))
    ),
    commands.registerCommand(
      MORIARTY_COMMAND_NAME.chatFileEdit,
      (proposal: FileEditProposal, mode?: ChatEditMode, write?: unknown) => inlineEdit.chatEdit(proposal, mode, write)
    ),
    commands.registerCommand(
      MORIARTY_COMMAND_NAME.chatFileCreate,
      (file: string, content: string, mode?: ChatEditMode, write?: unknown) => inlineEdit.chatCreate(file, content, mode, write)
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.addTests, () =>
      inlineEdit.writeTests()
    ),
    ...Object.entries(TEMPLATE_COMMANDS).map(([command, template]) =>
      commands.registerCommand(command, () => runTemplate(template))
    ),
    ...Object.entries(EDIT_COMMANDS).map(([command, instruction]) =>
      commands.registerCommand(command, () =>
        inlineEdit.run({ instruction, requireSelection: true })
      )
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.enable, () => setEnabled(true)),
    commands.registerCommand(MORIARTY_COMMAND_NAME.disable, () =>
      setEnabled(false)
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.statusBarMenu, () =>
      statusBar.showNativeEngineMenu().catch((error) => logger.error(`Native engine status menu failed: ${messageOf(error)}`))
    ),
    commands.registerCommand(
      MORIARTY_COMMAND_NAME.templateCompletion,
      (template: string) => runTemplate(template)
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.stopGeneration, () =>
      generations.stopAll()
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.manageProviders, async () => 
{
      commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyManageProviders,
        true
      )
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.providers)
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.embeddings, async () => 
{
      commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyEmbeddingsTab,
        true
      )
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.embeddings)
    }),
    commands.registerCommand(
      MORIARTY_COMMAND_NAME.conversationHistory,
      async () => 
{
        commands.executeCommand(
          "setContext",
          EXTENSION_CONTEXT_NAME.moriartyConversationHistory,
          true
        )
        sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.history)
      }
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.review, async () => 
{
      commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyReviewTab,
        true
      )
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.review)
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.templates, () =>
      sidebarProvider.editDefaultTemplates()
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.manageTemplates, async () => 
{
      commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyManageTemplates,
        true
      )
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.settings)
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.hideBackButton, () => 
{
      commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyManageTemplates,
        false
      )
      commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyConversationHistory,
        false
      )
      commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyManageProviders,
        false
      )
      commands.executeCommand(
        "setContext",
        EXTENSION_CONTEXT_NAME.moriartyReviewTab,
        false
      )
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.openChat, () => 
{
      commands.executeCommand(MORIARTY_COMMAND_NAME.hideBackButton)
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.chat)
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.settings, () => 
{
      vscode.commands.executeCommand(
        "workbench.action.openSettings",
        EXTENSION_NAME
      )
    }),
    commands.registerCommand(
      MORIARTY_COMMAND_NAME.generateCommitMessage,
      async () => 
{
        const chat = await requireChat()
        if (chat) await generateCommitMessage(chat, templateProvider)
      }
    ),
    // Turn this machine into a node and put a pairing code on the clipboard.
    commands.registerCommand(MORIARTY_COMMAND_NAME.shareOllama, async () => 
{
      try 
{
        const status = await p2p.host.newPairingCode()
        if (status.pairingCode) 
{
          await vscode.env.clipboard.writeText(status.pairingCode)
        }
        const choice = await window.showInformationMessage(
          `Moriarty is sharing this computer's Ollama as "${status.name}". ` +
            "A pairing code is on the clipboard; paste it into Moriarty on your other device within ten minutes.",
          "Open providers"
        )
        if (choice) 
{
          await commands.executeCommand(MORIARTY_COMMAND_NAME.focusSidebar)
          await commands.executeCommand(MORIARTY_COMMAND_NAME.manageProviders)
        }
      }
 catch (error) 
{
        window.showErrorMessage(
          `Moriarty could not start sharing: ${
            messageOf(error)
          }`
        )
      }
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.newConversation, () => 
{
      sidebarProvider.newConversation()
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.chat)
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.exportConversation, () =>
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartyExportConversation)
    ),
    commands.registerCommand(MORIARTY_COMMAND_NAME.copyEntireChat, () => exportEntireChat("copy")),
    commands.registerCommand(MORIARTY_COMMAND_NAME.saveEntireChat, () => exportEntireChat("save")),
    commands.registerCommand(MORIARTY_COMMAND_NAME.showShortcuts, async () => 
{
      await commands.executeCommand("moriarty.sidebar.focus")
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartySetTab, WEBUI_TABS.chat)
      sidebarProvider.bridge?.emit(EVENT_NAME.moriartyShowShortcuts)
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.forgetAlwaysRunCommands, async () => 
{
      const key = `${EVENT_NAME.moriartyGlobalContext}-${GLOBAL_STORAGE_KEY.alwaysRunCommands}`
      const kept = context.globalState.get<string[]>(key) ?? []
      await context.globalState.update(key, undefined)
      window.showInformationMessage(
        kept.length
          ? `Moriarty will ask again before running ${kept.length === 1 ? "the command" : `the ${kept.length} commands`} you chose Always run for.`
          : "No commands were set to always run."
      )
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.revokeFileAccess, async () => 
{
      const chat = await requireChat()
      const revoked = (await chat?.revokeAlwaysAccess()) ?? 0
      const destructive = (await chat?.revokeDestructiveProjectApprovals()) ?? 0
      if (destructive) window.showInformationMessage(`Moriarty revoked ${destructive === 1 ? "one project destructive approval" : `${destructive} project destructive approvals`}.`)
      if (revoked) window.showInformationMessage(`Moriarty revoked ${revoked === 1 ? "one always-allowed grant" : `${revoked} always-allowed grants`}.`)
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.recoverEditOperations, async () => 
{
      const root = workspace.workspaceFolders?.[0]?.uri.fsPath
      if (!root) 
{
        window.showWarningMessage("Moriarty cannot recover edit operations without an open workspace.")
        return
      }
      const repository = new TodoRepository(
        async () => prepareProjectTodoStorage(currentProjectTodoStorage()),
        DEFAULT_EVIDENCE_STORAGE_LIMITS,
        () => [root]
      )
      await repository.initialize()
      const scope = { projectFingerprint: PROJECT_FINGERPRINT, conversationId: "host-recovery-" + uuidv4(), writer: "host-recovery" }
      try 
{
        await new EditOperationRecoveryHost(repository, root).show(scope)
      }
 finally 
{
        repository.close()
      }
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.openPanelChat, () => 
{
      commands.executeCommand("workbench.action.closeSidebar")
      fullScreenProvider.createOrShowPanel()
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.openCanvasPrimary, () => canvasPrimaryProvider.openPrimary()),
    commands.registerCommand(MORIARTY_COMMAND_NAME.openCanvasSecondary, () => canvasSecondaryProvider.openSecondary()),
    commands.registerCommand(MORIARTY_COMMAND_NAME.openCanvasEditor, () => canvasEditorProvider.openEditor()),
    commands.registerCommand(MORIARTY_COMMAND_NAME.openCanvasPanel, () => canvasPanelProvider.openPanel()),
    commands.registerCommand(MORIARTY_COMMAND_NAME.nativeEngineDemoStart, () => {
      if (!nativeEngineDemoHost)
      {
        nativeEngineDemoHost = new NativeEngineDiagnosticHost({
          executablePath: nativeEngineSettings.executablePath ?? undefined,
          host: nativeEngineSettings.host,
          port: nativeEngineSettings.port,
          manageProcess: nativeEngineSettings.manageEngine
        })
        context.subscriptions.push(nativeEngineDemoHost)
      }
      if (nativeEngineDemoHost.start()) logger.info("Native engine diagnostics demonstration started.")
      else logger.warn("Native engine diagnostics demonstration is already running or unavailable.")
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.nativeEngineDemoStop, () => {
      nativeEngineDemoHost?.stop()
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.nativeEngineStart, () => {
      if (!nativeEngineHost.start()) logger.warn("The native engine could not be started; the reported cause is shown in the native engine dashboard.")
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.nativeEngineStop, () => {
      nativeEngineHost.stop()
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.nativeEngineRestart, () => {
      nativeEngineHost.restart()
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.nativeEngineConnect, () => {
      nativeEngineHost.connect()
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.nativeEngineDisconnect, () => {
      nativeEngineHost.disconnect()
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.nativeEngineReconnect, () => {
      nativeEngineHost.reconnect()
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.openUiLab, () => {
      uiLabProvider.createOrShow()
    }),
    commands.registerCommand(MORIARTY_COMMAND_NAME.agentBenchStatus, () => uiLabProvider.agentBenchStatus()),
    // From the editor (no arguments), or the explorer (clicked uri plus the
    // whole multi-selection as the second argument).
    commands.registerCommand(
      MORIARTY_COMMAND_NAME.addFileToContext,
      async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => 
{
        const uris = selected?.length
          ? selected
          : clicked
            ? [clicked]
            : window.activeTextEditor
              ? [window.activeTextEditor.document.uri]
              : []

        let added = 0
        for (const uri of uris) 
{
          if (uri.scheme !== "file") continue
          const stat = await workspace.fs.stat(uri).then(
            (s) => s,
            () => undefined
          )
          if (!stat || stat.type !== vscode.FileType.File) continue
          const filePath = workspace.asRelativePath(uri)
          const fileContextItem: ContextItem = {
            id: filePath,
            category: "files",
            name: path.basename(uri.fsPath),
            path: filePath
          }
          sidebarProvider.addContextItem(fileContextItem)
          added++
        }

        if (added === 0) 
{
          window.showInformationMessage("No file to add to the chat context.")
        }
 else if (uris.length > 1) 
{
          window.setStatusBarMessage(
            `Moriarty: added ${added} files to the chat context`,
            4000
          )
        }
      }
    ),
    commands.registerCommand(
      MORIARTY_COMMAND_NAME.addSelectionToContext,
      async () => 
{
        const editor = window.activeTextEditor
        if (editor && !editor.selection.isEmpty) 
{
          const selection = editor.selection
          const selectedText = editor.document.getText(selection)
          const filePath = workspace.asRelativePath(editor.document.uri.fsPath)
          const selectionContextItem: SelectionContextItem = {
            id: uuidv4(),
            category: "selection",
            name: `Selection from ${path.basename(filePath)} (L${
              selection.start.line + 1
            }-L${selection.end.line + 1})`,
            path: filePath,
            content: selectedText,
            selectionRange: {
              startLine: selection.start.line,
              startCharacter: selection.start.character,
              endLine: selection.end.line,
              endCharacter: selection.end.character
            }
          }
          if (sidebarProvider.addContextItem) 
{
            sidebarProvider.addContextItem(selectionContextItem)
          }
        }
 else 
{
          window.showInformationMessage("No text selected to add to context.")
        }
      }
    ),
    workspace.onDidCloseTextDocument((document) => 
{
      const filePath = document.uri.fsPath
      fileInteractionCache.endSession()
      fileInteractionCache.delete(filePath)
    }),
    workspace.onDidOpenTextDocument((document) => 
{
      const filePath = document.uri.fsPath
      fileInteractionCache.startSession(filePath)
      fileInteractionCache.incrementVisits()
    }),
    workspace.onDidChangeTextDocument((e) => 
{
      const changes = e.contentChanges[0]
      if (!changes) return
      const lastCompletion = completionProvider.lastCompletionText
      const isLastCompltionMultiline = getLineBreakCount(lastCompletion) > 1
      completionProvider.setAcceptedLastCompletion(
        !!(
          changes.text &&
          lastCompletion &&
          changes.text === lastCompletion &&
          isLastCompltionMultiline
        )
      )
      const currentLine = changes.range.start.line
      const currentCharacter = changes.range.start.character
      fileInteractionCache.incrementStrokes(currentLine, currentCharacter)
    }),
    // Kept alive while hidden, so a draft, a reply still streaming and the
    window.registerWebviewViewProvider("moriarty.sidebar", sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    window.registerWebviewViewProvider("moriarty.canvas.primary", canvasPrimaryProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    window.registerWebviewViewProvider("moriarty.canvas.secondary", canvasSecondaryProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    window.registerWebviewViewProvider("moriarty.canvas.panel", canvasPanelProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    window.registerWebviewViewProvider("moriarty.agentBench", uiLabProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    window.onDidChangeTextEditorSelection(() => 
{
      completionProvider.abortCompletion()
      delayExecution(() => 
{
        completionProvider.setAcceptedLastCompletion(false)
      }, 200)
    }),
    workspace.onDidChangeConfiguration((event) => 
{
      if (event.affectsConfiguration("moriarty")) statusBar.refresh()
      if (event.affectsConfiguration("moriarty.interface.canvas.locations"))
        applyMoriartyCanvasLocations(canvasHosts)
      // The configured Alice interface address changes without any rebuild: every
      // open canvas re-observes it and loads the page it now serves.
      if (event.affectsConfiguration(MORIARTY_ALICE_URL_SETTING))
        refreshAliceInterface(canvasHosts)
    })
  )

  applyMoriartyCanvasLocations(canvasHosts)
  statusBar.refresh()
  void providerSetup.then(() => 
{
    statusBar.refresh()
    logStartup(context, startedAt)
  })
}


export function deactivate()
{
  widgetZeroJournal?.close()
  widgetZeroJournal = undefined
  closeTodoDatabases()
  logger.info("Moriarty deactivated")
}
