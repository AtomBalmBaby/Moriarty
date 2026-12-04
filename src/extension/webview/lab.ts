import * as vscode from "vscode"

import { EVENT_NAME } from "../../common/constants"
import { liveObservationHub } from "../live-observation-hub"
import { ExtensionBridge } from "../messaging/bridge"
import { getNonce } from "../utils"

export class UiLabProvider {
  private _panel?: vscode.WebviewPanel
  private _bridge?: ExtensionBridge
  private _unsubscribe?: () => void

  public constructor(private readonly _context: vscode.ExtensionContext) {}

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
