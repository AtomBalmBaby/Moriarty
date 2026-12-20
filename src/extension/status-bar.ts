import { ThemeColor, window, workspace, type ExtensionContext, type StatusBarItem } from "vscode"

import {
  ACTIVE_FIM_PROVIDER_STORAGE_KEY
} from "../common/constants"
import { MoriartyProvider } from "../common/types"

import { GenerationTracker } from "./generations"
import {
  WorkspaceIndexState,
  WorkspaceIntelligenceIndex
} from "./workspace-index"
import type { NativeEngineDiagnosticHost } from "./native-engine/native-engine-host"

const ICON_IDLE = "$(code)"
const ICON_BUSY = "$(loading~spin)"

const formatBytes = (size: number) => 
{
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

const formatDuration = (milliseconds: number | undefined) => 
{
  if (milliseconds === undefined) return "not recorded"
  if (milliseconds < 1000) return `${milliseconds} ms`
  return `${(milliseconds / 1000).toFixed(1)} s`
}

const formatSyncTime = (value: string) => 
{
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  })
}

/**
 * Moriarty's existing status item reflects FIM settings and the workspace index.
 */
export class MoriartyStatusBar 
{
  private readonly _subscription: { dispose(): void }
  private readonly _indexSubscription?: { dispose(): void }
  private readonly _nativeEngineSubscription?: () => void
  private _refreshTimer?: ReturnType<typeof setTimeout>
  private _renderedText?: string
  private _renderedTooltip?: string
  private _renderedCommand?: string
  private _visible = false

  constructor(
    private readonly _item: StatusBarItem,
    private readonly _context: Pick<ExtensionContext, "globalState">,
    private readonly _generations: GenerationTracker,
    private readonly _workspaceIndex?: WorkspaceIntelligenceIndex,
    private readonly _nativeEngineHost?: NativeEngineDiagnosticHost,
    private readonly _openNativeDashboardInEditor?: () => void,
    private readonly _openNativeDashboardExternally?: () => void
  )
  {
    this._item.name = "Moriarty Native Engine"
    this._subscription = _generations.onDidChange(() => this.refresh())
    this._indexSubscription = _workspaceIndex?.onDidChange(() =>
    {
      if (this._refreshTimer) return
      this._refreshTimer = setTimeout(() =>
      {
        this._refreshTimer = undefined
        this.refresh()
      }, 250)
    })
    this._nativeEngineSubscription = _nativeEngineHost?.subscribe(() => this.refresh())
  }

  private indexLines(state: WorkspaceIndexState | undefined): string[] 
{
    if (!state) return ["Workspace index: not initialized"]
    const folders = (workspace.workspaceFolders ?? []).map((folder) => folder.name).join(", ") || "no workspace folder"
    const pending = state.filesPending ? ` · ${state.filesPending} pending` : ""
    const progress = state.status === "scanning" || (state.status === "indexing" && !state.discoveryComplete)
      ? `${state.filesIndexed} files indexed · ${state.filesDiscovered} discovered (total unknown)`
      : state.status === "indexing"
        ? `${state.filesIndexed}/${state.filesDiscovered} files indexed${pending}`
        : `${state.filesIndexed} files indexed`
    return [
      `Workspace index: ${state.status} · ${folders}`,
      `${progress} · ${state.symbolsIndexed} symbols · ${state.filesSkipped} skipped · ${state.filesFailed} failed`,
      `Workers: ${state.activeWorkers} active · queue ${state.queueDepth} · duration ${formatDuration(state.currentIndexDurationMs ?? state.lastIndexDurationMs)}`,
      `Database ${formatBytes(state.storageBytes)} · SQLite cache cap ${formatBytes(state.sqliteCacheLimitBytes)} · active file buffers ${formatBytes(state.activeSourceBytes)} (peak ${formatBytes(state.peakSourceBytes)})`,
      `Symbol provider calls: ${state.symbolProviderCalls}${state.lastSynchronized ? ` · last sync ${formatSyncTime(state.lastSynchronized)}` : " · never synchronized"}`,
      ...(state.error ? [`Index error: ${state.error}`] : [])
    ]
  }

  private indexIcon(): string 
{
    const status = this._workspaceIndex?.snapshot.status
    if (status === "scanning" || status === "indexing") return " $(sync~spin)"
    if (status === "paused") return " $(debug-pause)"
    if (status === "error") return " $(warning)"
    return ""
  }

  private render(text: string, tooltip: string, command?: string) 
{
    if (this._renderedText !== text) 
{
      this._item.text = text
      this._renderedText = text
    }
    if (this._renderedTooltip !== tooltip) 
{
      this._item.tooltip = tooltip
      this._renderedTooltip = tooltip
    }
    if (this._renderedCommand !== command) 
{
      this._item.command = command
      this._renderedCommand = command
    }
    if (!this._visible) 
{
      this._item.show()
      this._visible = true
    }
  }

  private showBusy()
  {
    if (this._nativeEngineHost) {
      this.refresh()
      return
    }
    this.render(
      `${ICON_BUSY}${this.indexIcon()}`,
      ["Moriarty is generating — click to stop", ...this.indexLines(this._workspaceIndex?.snapshot)].join("\n")
    )
  }

  private nativeEngineLines(): string[]
  {
    if (!this._nativeEngineHost) return []
    const operational = this._nativeEngineHost.operational()
    const lifecycle = this._nativeEngineHost.lifecycleState()
    const stateLabel = lifecycle === "connected"
      ? "Connected"
      : lifecycle === "starting"
        ? "Starting"
        : lifecycle === "connecting"
          ? "Connecting"
          : lifecycle === "failure"
            ? "Failure"
            : lifecycle === "stopped"
              ? "Stopped"
              : "Disconnected"
    const lines = [
      `Native Engine: ${stateLabel}`,
      `Hosting mode: ${operational.hostingMode}`,
      `Endpoint: ${operational.endpoint}`,
      `Connection: ${operational.connection}`
    ]
    if (operational.processRunning || operational.processPid !== null)
      lines.push(`Process: ${operational.processPid !== null ? `PID ${operational.processPid}` : "owned process running"}`)
    lines.push(`Participant: ${operational.participant}`)
    if (operational.lastError) lines.push(`Latest error: ${operational.lastError}`)
    lines.push("Click for native engine controls")
    return lines
  }

  private nativeEngineLifecycleText(): { text: string; color: ThemeColor }
  {
    const lifecycle = this._nativeEngineHost?.lifecycleState() ?? "stopped"
    if (lifecycle === "connected") return { text: "$(circle-filled) Native Engine", color: new ThemeColor("charts.green") }
    if (lifecycle === "starting" || lifecycle === "connecting") return { text: "$(circle-filled) Native Engine", color: new ThemeColor("charts.yellow") }
    if (lifecycle === "failure") return { text: "$(circle-filled) Native Engine", color: new ThemeColor("charts.red") }
    return { text: "$(circle-filled) Native Engine", color: new ThemeColor("charts.gray") }
  }

  public refresh()
  {
    if (this._nativeEngineHost)
    {
      const state = this.nativeEngineLifecycleText()
      this._item.color = state.color
      this.render(state.text, this.nativeEngineLines().join("\n"), "moriarty.statusBarMenu")
      return
    }
    if (this._generations.state.busy) { this.showBusy(); return }

    const config = workspace.getConfiguration("moriarty")
    if (!config.get<boolean>("enabled", true))
    {
      if (this._visible)
      {
        this._item.hide()
        this._visible = false
      }
      return
    }

    const autoSuggest = config.get<boolean>("autoSuggestEnabled", true)
    const provider = this._context.globalState.get<MoriartyProvider>(ACTIVE_FIM_PROVIDER_STORAGE_KEY)
    const lines = [
      provider
        ? `Moriarty · ${provider.modelName} (${provider.label})`
        : "Moriarty · no FIM provider selected",
      autoSuggest
        ? "Auto-suggest is on"
        : "Auto-suggest is off — trigger completions manually with Alt+\\",
      ...this.indexLines(this._workspaceIndex?.snapshot),
      "Click for options"
    ]
    this.render(`${autoSuggest ? ICON_IDLE : `${ICON_IDLE} off`}${this.indexIcon()}`, lines.join("\n"), "moriarty.statusBarMenu")
  }

  public async showNativeEngineMenu(): Promise<void>
  {
    if (!this._nativeEngineHost) return
    const operational = this._nativeEngineHost.operational()
    const lifecycle = this._nativeEngineHost.lifecycleState()
    const items: Array<{ label: string; description?: string; action: string }> = [
      { label: "$(window) Open native engine dashboard in VS Code", action: "dashboard-vscode" },
      { label: "$(link-external) Open native engine dashboard in external browser", action: "dashboard-browser" }
    ]
    if (operational.hostingMode === "managed")
    {
      items.push(
        { label: "$(play) Start", action: "start" },
        { label: "$(debug-stop) Stop", action: "stop" },
        { label: "$(refresh) Restart", action: "restart" }
      )
    }
    else
    {
      items.push(
        { label: "$(plug) Connect", action: "connect" },
        { label: "$(debug-disconnect) Disconnect", action: "disconnect" },
        { label: "$(refresh) Reconnect", action: "reconnect" }
      )
    }
    items.push(
      { label: "$(gear) Open engine settings", action: "settings" },
      { label: "$(output) Show engine output and diagnostics", action: "diagnostics" }
    )
    const picked = await window.showQuickPick(items, {
      title: `Native Engine — ${lifecycle}`,
      placeHolder: "Choose a native engine dashboard or lifecycle action"
    })
    switch (picked?.action)
    {
      case "dashboard-vscode":
        this._openNativeDashboardInEditor?.()
        break
      case "dashboard-browser":
        this._openNativeDashboardExternally?.()
        break
      case "start":
        await import("vscode").then(({ commands }) => commands.executeCommand("moriarty.nativeEngine.start"))
        break
      case "stop":
        await import("vscode").then(({ commands }) => commands.executeCommand("moriarty.nativeEngine.stop"))
        break
      case "restart":
        await import("vscode").then(({ commands }) => commands.executeCommand("moriarty.nativeEngine.restart"))
        break
      case "connect":
        await import("vscode").then(({ commands }) => commands.executeCommand("moriarty.nativeEngine.connect"))
        break
      case "disconnect":
        await import("vscode").then(({ commands }) => commands.executeCommand("moriarty.nativeEngine.disconnect"))
        break
      case "reconnect":
        await import("vscode").then(({ commands }) => commands.executeCommand("moriarty.nativeEngine.reconnect"))
        break
      case "settings":
        await import("vscode").then(({ commands }) => commands.executeCommand("workbench.action.openSettings", "moriarty.nativeEngine"))
        break
      case "diagnostics":
        this._openNativeDashboardInEditor?.()
        break
    }
    this.refresh()
  }

  public dispose()
  {
    if (this._refreshTimer) clearTimeout(this._refreshTimer)
    this._subscription.dispose()
    this._indexSubscription?.dispose()
    this._nativeEngineSubscription?.()
    this._item.dispose()
  }
}
