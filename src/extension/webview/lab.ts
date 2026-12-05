import * as vscode from "vscode"
import fs from "node:fs"
import path from "node:path"

import { EVENT_NAME } from "../../common/constants"
import { CONVERSATION_STORAGE_KEY } from "../../common/constants/storage"
import type { Conversation } from "../../common/types"
import { liveObservationHub } from "../live-observation-hub"
import { redactLiveObservationPayload } from "../live-observation"
import { ExtensionBridge } from "../messaging/bridge"
import { getNonce } from "../utils"

export class UiLabProvider {
  private _panel?: vscode.WebviewPanel
  private _bridge?: ExtensionBridge
  private _unsubscribe?: () => void

  public constructor(private readonly _context: vscode.ExtensionContext) {
    liveObservationHub.configureReplayStorage(_context)
  }

  public createOrShow(): void {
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
    this._bridge = new ExtensionBridge(this._panel.webview)
    this._bridge.handle(EVENT_NAME.twinnyUiLabReady, () => liveObservationHub.snapshot())
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetUnfiltered, () =>
      liveObservationHub.unfilteredSnapshot()
    )
    this._bridge.handle(EVENT_NAME.twinnyUiLabSetObservationFilter, (config) => {
      liveObservationHub.setFilterConfig(config)
    })
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetObservationMetrics, () =>
      liveObservationHub.metrics()
    )
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetHistory, () => this.getHistorySummaries())
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetHistoryConversation, (id) =>
      this.getHistoryConversation(id)
    )
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetReplayFixtures, () =>
      liveObservationHub.replayFixtureSummaries()
    )
    this._bridge.handle(EVENT_NAME.twinnyUiLabGetReplayFixture, (id) =>
      liveObservationHub.replayFixtureById(id)
    )
    this._unsubscribe = liveObservationHub.subscribe(this._bridge)

    this._panel.onDidDispose(
      () => {
        this._unsubscribe?.()
        this._unsubscribe = undefined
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
    return redactLiveObservationPayload(conversation) as Conversation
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
