import fs from "node:fs"
import path from "node:path"
import * as vscode from "vscode"

import { EVENT_NAME } from "../../common/constants"
import { CONVERSATION_STORAGE_KEY } from "../../common/constants/storage"
import { logger } from "../../common/logger"
import type { UiLabPresentationState } from "../../common/messaging/protocol"
import type { UiFrameworkSource } from "../../common/ui-framework/pipeline"
import type { Conversation } from "../../common/types"
import {
  type AgentBenchInitializationStatus,
  UiFrameworkAgentBench
} from "../ui-framework/agent-bench"
import type { UiFrameworkWidgetManager } from "../ui-framework/widget-manager"
import { redactLiveObservationPayload } from "../live-observation"
import { liveObservationHub } from "../live-observation-hub"
import { ExtensionBridge } from "../messaging/bridge"
import { syntheticWorkloadGenerator } from "../synthetic-workload"
import { getNonce } from "../utils"

export const MORIARTY_PLAYGROUND_AUTOLOAD_SETTING = "moriarty.playground.autoload"
export const MORIARTY_PLAYGROUND_IMPORT_DEBUG_SETTING = "moriarty.debug.playground.import"

export const shouldAutoloadMoriartyUiLab = (): boolean =>
  vscode.workspace.getConfiguration("moriarty").get<boolean>("playground.autoload", false)

export class UiLabProvider 
{
  private _panel?: vscode.WebviewPanel
  private _bridge?: ExtensionBridge
  private _unsubscribe?: () => void
  /**
   * One bench host per surface, so a panel disposing never unmounts the widget a
   * live view still reads. Keyed by surface name.
   */
  private readonly _benchHosts = new Map<string, () => void>()
  private readonly _benchInstanceId = "moriarty-agent-bench"
  private readonly _bench?: UiFrameworkAgentBench
  private readonly _manager?: UiFrameworkWidgetManager
  public constructor(private readonly _context: vscode.ExtensionContext, bench?: UiFrameworkAgentBench, manager?: UiFrameworkWidgetManager) {
    this._bench = bench
    this._manager = manager
    liveObservationHub.configureReplayStorage(_context)
  }

  public createOrShow(): void 
{
    if (this._panel) 
{
      this._panel.reveal(vscode.window.activeTextEditor?.viewColumn)
      return
    }

    const position = vscode.workspace.getConfiguration("moriarty").get<"panel" | "editor">("playground.position", "panel")
    if (position === "panel") {
      void vscode.commands.executeCommand("moriarty.agentBench.focus")
      return
    }

    this._panel = vscode.window.createWebviewPanel(
      "moriartyUiLab",
      "Moriarty UI Lab",
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        localResourceRoots: [this._context.extensionUri],
        retainContextWhenHidden: true
      }
    )

    this._panel.webview.html = this.getHtml(this._panel.webview)
    this.acquireBenchHost("panel")
    this._bridge = new ExtensionBridge(this._panel.webview)
    this._bridge.handle(EVENT_NAME.moriartyUiLabReady, () => liveObservationHub.snapshot())
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetUnfiltered, () =>
      liveObservationHub.unfilteredSnapshot()
    )
    // Every surface answers the same recording and history channels.
    this.registerRecordingHandlers(this._bridge)
    this._unsubscribe = liveObservationHub.subscribe(this._bridge)

    this._bridge.handle(EVENT_NAME.moriartyUiLabGetSyntheticScenarios, () =>
      syntheticWorkloadGenerator.scenarios())
    this._bridge.handle(EVENT_NAME.moriartyUiLabGenerateSynthetic, (config) =>
      syntheticWorkloadGenerator.generate(config))
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetSyntheticFixtures, () =>
      syntheticWorkloadGenerator.fixtureSummaries())
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetSyntheticFixture, (id) =>
      syntheticWorkloadGenerator.fixtureById(id))
    this._bridge.handle(EVENT_NAME.moriartyUiLabClearSynthetic, () =>
      ({ cleared: syntheticWorkloadGenerator.clear() }))
    this._bridge.handle(EVENT_NAME.moriartyUiLabSetPosition, (position) => {
      const normalized = position === "editor" ? "editor" : "panel"
      void vscode.workspace.getConfiguration("moriarty").update(
        "playground.position", normalized, vscode.ConfigurationTarget.Global).then(() => {
          this._manager?.move(
            this._benchInstanceId,
            normalized === "editor" ? "editor-area" : "lower-panel"
          )
          if (normalized === "panel" && this._panel) {
            this._panel.dispose()
            void vscode.commands.executeCommand("moriarty.agentBench.focus")
          } else {
            this.createOrShow()
          }
        })
      return normalized
    })
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetPresentationState, () =>
      this.getPresentationState())
    this._bridge.handle(EVENT_NAME.moriartyUiLabSetPresentationState, (state) =>
      this.setPresentationState(state))
    this._bridge.handle(EVENT_NAME.moriartyUiFrameworkGetSnapshot, (request) =>
      this.getFrameworkSnapshot(request?.source))
    this._panel.onDidDispose(
      () => {
        this._unsubscribe?.()
        this._unsubscribe = undefined
        this._bridge?.dispose()
        this._bridge = undefined
        this._panel = undefined
        this.releaseBenchHost("panel")
      },
      null,
      this._context.subscriptions
    )
  }

  public resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._context.extensionUri]
    }
    view.webview.html = this.getHtml(view.webview)
    const bridge = new ExtensionBridge(view.webview)
    this.acquireBenchHost("view")
    bridge.handle(EVENT_NAME.moriartyUiLabReady, () => liveObservationHub.snapshot())
    bridge.handle(EVENT_NAME.moriartyUiLabGetUnfiltered, () => liveObservationHub.unfilteredSnapshot())
    bridge.handle(EVENT_NAME.moriartyUiLabGetSyntheticScenarios, () => syntheticWorkloadGenerator.scenarios())
    bridge.handle(EVENT_NAME.moriartyUiLabGenerateSynthetic, (config) => syntheticWorkloadGenerator.generate(config))
    bridge.handle(EVENT_NAME.moriartyUiLabGetSyntheticFixtures, () => syntheticWorkloadGenerator.fixtureSummaries())
    bridge.handle(EVENT_NAME.moriartyUiLabGetSyntheticFixture, (id) => syntheticWorkloadGenerator.fixtureById(id))
    bridge.handle(EVENT_NAME.moriartyUiLabGetPosition, () =>
      vscode.workspace.getConfiguration("moriarty").get<"panel" | "editor">("playground.position", "panel"))
    bridge.handle(EVENT_NAME.moriartyUiLabGetPresentationState, () => this.getPresentationState())
    bridge.handle(EVENT_NAME.moriartyUiLabSetPresentationState, (state) => this.setPresentationState(state))
    bridge.handle(EVENT_NAME.moriartyUiFrameworkGetSnapshot, (request) =>
      this.getFrameworkSnapshot(request?.source))
    this.registerRecordingHandlers(bridge)
    const unsubscribe = liveObservationHub.subscribe(bridge)
    view.onDidDispose(() => {
      unsubscribe()
      bridge.dispose()
      this.releaseBenchHost("view")
    })
  }

  /**
   * The recording and history channels, registered the same way on every
   * surface. A surface that answers some of them and not the others leaves the
   * rest unanswered: the caller waits for a reply that never comes.
   */
  private registerRecordingHandlers(bridge: ExtensionBridge): void 
  {
    bridge.handle(EVENT_NAME.moriartyUiLabSetObservationFilter, (config) => 
    {
      liveObservationHub.setFilterConfig(config)
    })
    bridge.handle(EVENT_NAME.moriartyUiLabGetObservationMetrics, () =>
      liveObservationHub.metrics()
    )
    bridge.handle(EVENT_NAME.moriartyUiLabGetHistory, () => this.getHistorySummaries())
    bridge.handle(EVENT_NAME.moriartyUiLabGetHistoryConversation, (id) =>
      this.getHistoryConversation(id)
    )
    bridge.handle(EVENT_NAME.moriartyUiLabGetReplayFixtures, () =>
      liveObservationHub.replayFixtureSummaries()
    )
    bridge.handle(EVENT_NAME.moriartyUiLabGetReplayFixture, (id) =>
      liveObservationHub.replayFixtureById(id)
    )
    bridge.handle(EVENT_NAME.moriartyUiLabExportRecording, async () => 
    {
      const packageValue = liveObservationHub.exportRecording()
      const fileUri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file("moriarty-agent-bench-recording.json"),
        filters: { "Moriarty Agent Bench recording": ["json"] },
        saveLabel: "Export Recording"
      })
      if (!fileUri) return
      try 
      {
        await vscode.workspace.fs.writeFile(
          fileUri,
          new TextEncoder().encode(JSON.stringify(packageValue, null, 2))
        )
        await vscode.window.showInformationMessage(
          `Exported ${packageValue.events.length} retained Agent Bench events.`
        )
      }
      catch (error) 
      {
        await vscode.window.showErrorMessage(
          `Could not export the recording: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    })
    bridge.handle(EVENT_NAME.moriartyUiLabCopyRecording, async () => 
    {
      const packageValue = liveObservationHub.exportRecording()
      try 
      {
        await vscode.env.clipboard.writeText(JSON.stringify(packageValue, null, 2))
        await vscode.window.showInformationMessage(
          `Copied ${packageValue.events.length} retained Agent Bench events to the clipboard.`
        )
        return { copied: true, eventCount: packageValue.events.length }
      }
      catch (error) 
      {
        const message = error instanceof Error ? error.message : String(error)
        await vscode.window.showErrorMessage(`Could not copy the recording: ${message}`)
        return { copied: false, eventCount: packageValue.events.length, error: message }
      }
    })
    bridge.handle(EVENT_NAME.moriartyUiLabImportRecording, async () => 
    {
      const debugImport = vscode.workspace
        .getConfiguration("moriarty")
        .get<boolean>("debug.playground.import", false)
      const diagnostics: string[] = []
      const trace = (message: string) => 
      {
        if (!debugImport) return
        diagnostics.push(message)
        logger.debug(`Moriarty playground import: ${message}`)
      }

      trace("native file dialog opened")
      const fileUris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { "Moriarty Agent Bench recording": ["json"] },
        openLabel: "Import Recording"
      })
      if (!fileUris?.length) 
      {
        trace("native file dialog cancelled")
        return { imported: false, error: "Import cancelled.", ...(debugImport ? { diagnostics } : {}) }
      }
      trace(`selected uri: ${fileUris[0].toString(false)}`)
      try 
      {
        const data = await vscode.workspace.fs.readFile(fileUris[0])
        trace(`file read: ${data.byteLength} bytes`)
        // The file is read and parsed as it arrives. Export emits every retained
        // event and import places no byte bound, so a recording of any size stays
        // readable and only its structure is validated.
        const parsed = JSON.parse(new TextDecoder().decode(data))
        trace("JSON parsed")
        trace(`top-level format: ${typeof parsed === "object" && parsed ? String((parsed as Record<string, unknown>).format) : "missing"}`)
        const result = liveObservationHub.importRecordingPackage(parsed)
        if (result.imported) 
        {
          trace(`import accepted: ${result.title}`)
          await vscode.window.showInformationMessage(`Imported recording: ${result.title}.`)
        }
        else 
        {
          trace(`import rejected: ${result.error}`)
          await vscode.window.showErrorMessage(`Could not import recording: ${result.error}`)
        }
        return { ...result, ...(debugImport ? { diagnostics } : {}) }
      }
      catch (error) 
      {
        const message = error instanceof SyntaxError
          ? "The selected file is not valid JSON."
          : error instanceof Error ? error.message : "The selected file could not be read."
        trace(`import failed: ${message}`)
        await vscode.window.showErrorMessage(`Could not import recording: ${message}`)
        return { imported: false, error: message, ...(debugImport ? { diagnostics } : {}) }
      }
    })
  }

  private getPresentationState(): UiLabPresentationState {
    return this._context.globalState.get<UiLabPresentationState>(
      "moriarty.uiLab.presentationState") ?? {}
  }
  private setPresentationState(state: UiLabPresentationState): void {
    const next = { ...state }
    this._bench?.setPresentation(next)
    void this._context.globalState.update(
      "moriarty.uiLab.presentationState", next)
  }
  private acquireBenchHost(surface: string): void 
  {
    if (!this._bench || this._benchHosts.has(surface)) return
    this._benchHosts.set(surface, this._bench.acquireHost(this._benchInstanceId))
  }
  /** What each Agent Bench surface has initialised, for diagnosis. */
  public agentBenchStatus(): AgentBenchInitializationStatus 
  {
    return {
      surfaces: [...this._benchHosts.keys()],
      hosts: this._benchHosts.size,
      panelOpen: this._panel !== undefined,
      retainedEvents: liveObservationHub.metrics().replayEvents,
      journalRevision: this._bench?.view("live", 1).revision ?? 0,
      benchAvailable: this._bench !== undefined
    }
  }
  private getFrameworkSnapshot(source: UiFrameworkSource = "live") {
    return this._bench?.view(source, 10_000).events ?? []
  }
  private releaseBenchHost(surface: string): void 
  {
    this._benchHosts.get(surface)?.()
    this._benchHosts.delete(surface)
  }

  private getConversations(): Record<string, Conversation> 
{
    try 
{
      const diskPath = path.join(this._context.globalStorageUri.fsPath, "conversations.json")
      if (fs.existsSync(diskPath)) 
{
        const parsed = JSON.parse(fs.readFileSync(diskPath, "utf8")) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) 
{
          return parsed as Record<string, Conversation>
        }
      }
    }
 catch 
{
      // Fall back to the legacy global-state store.
    }
    return this._context.globalState.get<Record<string, Conversation>>(CONVERSATION_STORAGE_KEY) ?? {}
  }

  private getHistorySummaries() 
{
    return Object.values(this.getConversations())
      .filter((conversation) => !!conversation.id)
      .map((conversation) => ({
        id: conversation.id!,
        title: conversation.title?.trim() || "Untitled Conversation",
        updatedAt: conversation.updatedAt,
        messageCount: conversation.messages?.length ?? 0
      }))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }

  private getHistoryConversation(id: string): Conversation | undefined 
{
    const conversation = this.getConversations()[id]
    if (!conversation) return undefined
    return redactLiveObservationPayload(conversation) as Conversation
  }

  private getHtml(webview: vscode.Webview): string 
{
    const nonce = getNonce()
    const labScript = webview.asWebviewUri(
      vscode.Uri.joinPath(this._context.extensionUri, "out", "lab.js")
    ).with({ query: `v=${nonce}` })
    const css = webview.asWebviewUri(
      vscode.Uri.joinPath(this._context.extensionUri, "out", "lab.css")
    )
    const codiconCss = webview.asWebviewUri(
      vscode.Uri.joinPath(this._context.extensionUri, "assets", "codicon.css")
    )

    return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src vscode-resource: https: data:; font-src vscode-webview-resource:; script-src 'nonce-${nonce}'; style-src vscode-resource: 'unsafe-inline' http: https: data:;">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Moriarty UI Lab</title>
    <link href="${codiconCss}" rel="stylesheet">
    <link href="${css}" rel="stylesheet">
  </head>
  <body>
    <div id="ui-lab"></div>
    <script type="module" nonce="${nonce}" src="${labScript}"></script>
  </body>
</html>`
  }
}
