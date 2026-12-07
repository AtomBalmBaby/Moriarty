import * as vscode from "vscode"
import fs from "node:fs"
import path from "node:path"

import { EVENT_NAME } from "../../common/constants"
import { CONVERSATION_STORAGE_KEY } from "../../common/constants/storage"
import type { Conversation } from "../../common/types"
import type { UiLabPresentationState } from "../../common/messaging/protocol"
import { liveObservationHub } from "../live-observation-hub"
import { redactLiveObservationPayload } from "../live-observation"
import { logger } from "../../common/logger"
import { ExtensionBridge } from "../messaging/bridge"
import { getNonce } from "../utils"
import { syntheticWorkloadGenerator } from "../synthetic-workload"
import { uiFrameworkPipeline } from "../ui-framework/pipeline-hub"

export const MORIARTY_PLAYGROUND_AUTOLOAD_SETTING = "moriarty.playground.autoload"
export const MORIARTY_PLAYGROUND_IMPORT_DEBUG_SETTING = "moriarty.debug.playground.import"

export const shouldAutoloadMoriartyUiLab = (): boolean =>
  vscode.workspace.getConfiguration("moriarty").get<boolean>("playground.autoload", false)

export class UiLabProvider {
  private _panel?: vscode.WebviewPanel
  private _view?: vscode.WebviewView
  private _bridge?: ExtensionBridge
  private _unsubscribe?: () => void
  private _unsubscribePipeline?: () => void
  private _position: "panel" | "editor"
  private _presentationState: UiLabPresentationState = {}

  public constructor(private readonly _context: vscode.ExtensionContext) {
    liveObservationHub.configureReplayStorage(_context)
    this._position = this.readPosition()
    this._presentationState = this._context.globalState.get<UiLabPresentationState>(
      "moriarty.uiLab.presentationStateV1",
      {}
    )
    this._context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration("moriarty.playground.position")) return
        const position = this.readPosition()
        if (position !== this._position) void this.moveTo(position)
      })
    )
  }

  private attachBridge(webview: vscode.Webview): void {
    this.disposeActiveBridge()
    this._bridge = new ExtensionBridge(webview)
    this._bridge.handle(EVENT_NAME.twinnyUiFrameworkGetSnapshot, (payload) =>
      uiFrameworkPipeline.snapshot(payload.source)
    )
    this._bridge.handle(EVENT_NAME.twinnyUiFrameworkGetMetrics, () =>
      uiFrameworkPipeline.metrics()
    )
    this._bridge.handle(EVENT_NAME.twinnyUiFrameworkBenchmark, (benchmark) =>
      uiFrameworkPipeline.benchmark(
        benchmark.eventCount,
        benchmark.payloadBytes
      )
    )
    this._bridge.handle(EVENT_NAME.twinnyUiFrameworkRequest, async (request) => {
      try {
        return {
          source: request.source,
          workSessionId: request.workSessionId,
          sourceSessionId: request.sourceSessionId,
          correlationId: request.correlationId ?? `ui-request-${Date.now().toString(36)}`,
          category: request.category,
          payload: await uiFrameworkPipeline.request(request)
        }
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : "Pipeline request failed."
        }
      }
    })
    this._unsubscribePipeline = uiFrameworkPipeline.subscribe("any", (envelope) =>
      this._bridge?.emit(EVENT_NAME.twinnyUiFrameworkEvent, envelope)
    )
    this._bridge.handle(EVENT_NAME.twinnyUiLabReady, () => liveObservationHub.snapshot())
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetUnfiltered, () => liveObservationHub.unfilteredSnapshot())
    this._bridge.handle(EVENT_NAME.twinnyUiLabSetObservationFilter, (config) => liveObservationHub.setFilterConfig(config))
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetObservationMetrics, () => liveObservationHub.metrics())
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetHistory, () => this.getHistorySummaries())
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetHistoryConversation, (id) => this.getHistoryConversation(id))
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetReplayFixtures, () => liveObservationHub.replayFixtureSummaries())
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetReplayFixture, (id) => liveObservationHub.replayFixtureById(id))
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetSyntheticScenarios, () => syntheticWorkloadGenerator.scenarios())
    this._bridge.handle(EVENT_NAME.twinnyUiLabGenerateSynthetic, (config) => syntheticWorkloadGenerator.generate(config))
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetSyntheticFixtures, () => [
      ...syntheticWorkloadGenerator.fixtureSummaries(),
      ...liveObservationHub.syntheticFixtureSummaries()
    ])
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetSyntheticFixture, (id) =>
      syntheticWorkloadGenerator.fixtureById(id) ?? liveObservationHub.replayFixtureById(id)
    )
    this._bridge.handle(EVENT_NAME.twinnyUiLabClearSynthetic, () => ({
      cleared:
        syntheticWorkloadGenerator.clear() +
        liveObservationHub.removeSyntheticImportedFixtures() +
        uiFrameworkPipeline.clearSource("synthetic")
    }))
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetPosition, () => this._position)
    this._bridge.handle(EVENT_NAME.twinnyUiLabSetPosition, async (position) => {
      await this.moveTo(position)
      return position
    })
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetPresentationState, () => this._presentationState)
    this._bridge.handle(EVENT_NAME.twinnyUiLabSetPresentationState, (state) => {
      this._presentationState = state
      void this._context.globalState.update("moriarty.uiLab.presentationStateV1", state)
    })
    this._bridge.handle(EVENT_NAME.twinnyUiLabExportRecording, async () => {
      const packageValue = liveObservationHub.exportRecording()
      const fileUri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file("moriarty-agent-bench-recording.json"),
        filters: { "Moriarty Agent Bench recording": ["json"] },
        saveLabel: "Export Recording"
      })
      if (!fileUri) return
      await vscode.workspace.fs.writeFile(
        fileUri,
        new TextEncoder().encode(JSON.stringify(packageValue, null, 2))
      )
    })
    this._bridge.handle(EVENT_NAME.twinnyUiLabCopyRecording, async () => {
      const packageValue = liveObservationHub.exportRecording()
      try {
        await vscode.env.clipboard.writeText(JSON.stringify(packageValue, null, 2))
        return { copied: true, eventCount: packageValue.events.length }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { copied: false, eventCount: packageValue.events.length, error: message }
      }
    })
    this._bridge.handle(EVENT_NAME.twinnyUiLabExportSynthetic, async (id) => {
      const packageValue =
        syntheticWorkloadGenerator.recordingById(id) ??
        liveObservationHub.exportSyntheticFixturePackage(id)
      if (!packageValue) return { exported: false, error: "Synthetic recording not found." }
      const fileUri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`${packageValue.metadata.id}.json`),
        filters: { "Moriarty Synthetic Agent Bench recording": ["json"] },
        saveLabel: "Export Synthetic Recording"
      })
      if (!fileUri) return { exported: false, error: "Export cancelled." }
      await vscode.workspace.fs.writeFile(
        fileUri,
        new TextEncoder().encode(JSON.stringify(packageValue, null, 2))
      )
      return { exported: true }
    })
    this._bridge.handle(EVENT_NAME.twinnyUiLabCopySynthetic, async (id) => {
      const packageValue =
        syntheticWorkloadGenerator.recordingById(id) ??
        liveObservationHub.exportSyntheticFixturePackage(id)
      if (!packageValue) return { copied: false, eventCount: 0, error: "Synthetic recording not found." }
      try {
        await vscode.env.clipboard.writeText(JSON.stringify(packageValue, null, 2))
        return { copied: true, eventCount: packageValue.events.length }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { copied: false, eventCount: packageValue.events.length, error: message }
      }
    })
    this._bridge.handle(EVENT_NAME.twinnyUiLabImportRecording, async () => {
      const fileUris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { "Moriarty Agent Bench recording": ["json"] },
        openLabel: "Import Recording"
      })
      if (!fileUris?.length) return { imported: false, error: "Import cancelled." }
      try {
        const data = await vscode.workspace.fs.readFile(fileUris[0])
        if (data.byteLength > 50 * 1024 * 1024) {
          return { imported: false, error: "Recording is too large." }
        }
        return liveObservationHub.importRecordingPackage(JSON.parse(new TextDecoder().decode(data)))
      } catch (error) {
        return {
          imported: false,
          error: error instanceof SyntaxError
            ? "The selected file is not valid JSON."
            : error instanceof Error ? error.message : "The recording could not be read."
        }
      }
    })
    this._unsubscribe = liveObservationHub.subscribe(this._bridge)
  }

  private disposeActiveBridge(): void {
    this._unsubscribe?.()
    this._unsubscribe = undefined
    this._unsubscribePipeline?.()
    this._unsubscribePipeline = undefined
    this._bridge?.dispose()
    this._bridge = undefined
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this._view = webviewView
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._context.extensionUri]
    }
    if (this._position !== "panel") {
      webviewView.webview.html = ""
      return
    }
    webviewView.webview.html = this.getHtml(webviewView.webview)
    this.attachBridge(webviewView.webview)
    webviewView.onDidDispose(() => {
      if (this._view === webviewView) this._view = undefined
      this.disposeActiveBridge()
    })
  }

  public readPosition(): "panel" | "editor" {
    const value = vscode.workspace
      .getConfiguration("moriarty")
      .get<string>("playground.position", "panel")
    return value === "editor" ? "editor" : "panel"
  }

  public async moveTo(position: "panel" | "editor"): Promise<void> {
    if (position !== "panel" && position !== "editor") return
    const previous = this._position
    this._position = position
    await vscode.workspace
      .getConfiguration("moriarty")
      .update("playground.position", position, vscode.ConfigurationTarget.Global)
    if (previous === position) {
      if (position === "panel") {
        await this.revealPanel()
      } else {
        this.createEditorPanel()
      }
      return
    }
    if (position === "panel") {
      if (this._panel) {
        this.disposeActiveBridge()
        this._panel.dispose()
        this._panel = undefined
      }
      if (this._view) {
        this._view.webview.html = this.getHtml(this._view.webview)
        this.attachBridge(this._view.webview)
      }
      await this.revealPanel()
    } else {
      if (this._view) {
        this.disposeActiveBridge()
        this._view.webview.html = ""
      }
      this.createEditorPanel()
    }
  }

  private async revealPanel(): Promise<void> {
    const commands = [
      "moriarty.agentBench.focus",
      "workbench.view.extension.moriarty-agent-bench"
    ]
    for (const command of commands) {
      try {
        await vscode.commands.executeCommand(command)
        if (this._view) {
          this._view.show(true)
        }
        return
      } catch {
        // Try the alternate native view/container reveal command.
      }
    }
  }

  public createOrShow(): void {
    this._position = this.readPosition()
    if (this._position === "panel") {
      void vscode.commands.executeCommand("moriarty.agentBench.focus")
      return
    }
    this.createEditorPanel()
  }

  private createEditorPanel(): void {
    this._position = "editor"
    if (this._panel) {
      this._panel.reveal(vscode.window.activeTextEditor?.viewColumn)
      return
    }

    this._panel = vscode.window.createWebviewPanel(
      "moriartyUiLab",
      "Moriarty UI Lab",
      vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        localResourceRoots: [this._context.extensionUri],
        retainContextWhenHidden: true
      }
    )

    this._panel.webview.html = this.getHtml(this._panel.webview)
    this.attachBridge(this._panel.webview)

    this._panel.onDidDispose(
      () => {
        this._unsubscribe?.()
        this._unsubscribe = undefined
        this._unsubscribePipeline?.()
        this._unsubscribePipeline = undefined
        this._bridge?.dispose()
        this._bridge = undefined
        this._panel = undefined
      },
      null,
      this._context.subscriptions
    )
  }

  private getConversations(): Record<string, Conversation> {
    try {
      const diskPath = path.join(this._context.globalStorageUri.fsPath, "conversations.json")
      if (fs.existsSync(diskPath)) {
        const parsed = JSON.parse(fs.readFileSync(diskPath, "utf8")) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, Conversation>
        }
      }
    } catch {
      // Fall back to the legacy global-state store.
    }
    return this._context.globalState.get<Record<string, Conversation>>(CONVERSATION_STORAGE_KEY) ?? {}
  }

  private getHistorySummaries() {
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

  private getHistoryConversation(id: string): Conversation | undefined {
    const conversation = this.getConversations()[id]
    if (!conversation) return undefined
    const redacted = redactLiveObservationPayload(conversation) as Conversation
    uiFrameworkPipeline.publish({
      source: "history",
      workSessionId: id,
      sourceSessionId: `history-${id}`,
      producerId: `history:${id}`,
      category: "conversation.history",
      role: "notification",
      lifecycle: "updated",
      title: redacted.title?.trim() || "Historical conversation",
      payload: redacted
    })
    return redacted
  }

  private getHtml(webview: vscode.Webview): string {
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
