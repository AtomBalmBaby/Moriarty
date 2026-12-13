import * as vscode from "vscode"

import { GenerationTracker } from "../generations"
import { P2pRuntime } from "../p2p/runtime"
import type { TeamPlugins } from "../team/plugins-page"
import { TeamShare } from "../team/share"
import type { WorkspaceSearchProvider } from "../tools/workspace"
import { getNonce } from "../utils"

import { BaseProvider } from "./base"

export class FullScreenProvider extends BaseProvider 
{
  private _panel?: vscode.WebviewPanel

  constructor(
    context: vscode.ExtensionContext,
    templateDir: string,
    generations: GenerationTracker,
    p2p?: P2pRuntime,
    teamShare?: TeamShare,
    teamPlugins?: TeamPlugins,
    workspaceSearch?: WorkspaceSearchProvider
  ) 
{
    super(context, templateDir, generations, undefined, undefined, p2p, teamShare, teamPlugins, workspaceSearch)
    this.context = context
  }

  public createOrShowPanel() 
{
    const columnToShowIn = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined

    if (this._panel) 
{
      this._panel.reveal(columnToShowIn)
    }
 else 
{
      this._panel = vscode.window.createWebviewPanel(
        "moriartyFullScreenPanel",
        "Moriarty",
        columnToShowIn || vscode.ViewColumn.One,
        {
          enableScripts: true,
          localResourceRoots: [this.context.extensionUri],
          retainContextWhenHidden: true,
        }
      )

      this._panel.webview.html = this.getHtmlForWebview(this._panel.webview)

      this.registerWebView(this._panel.webview)

      this._panel.onDidDispose(
        () => 
{
          this._panel = undefined
        },
        null,
        this.context.subscriptions
      )
    }
  }

  private getHtmlForWebview(webview: vscode.Webview) 
{
    const nonce = getNonce()
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "out", "sidebar.js")
    ).with({ query: `v=${nonce}` })

    const codiconCssUri = vscode.Uri.joinPath(
      this.context.extensionUri,
      "assets",
      "codicon.css"
    )

    const css = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "out", "sidebar.css")
    ).with({ query: `v=${nonce}` })

    const codiconCssWebviewUri = webview.asWebviewUri(codiconCssUri)

    return `<!DOCTYPE html>
    <html lang="en">
      <head>
          <title>Moriarty</title>
          <link href="${codiconCssWebviewUri}" rel="stylesheet">
          <link href="${css}" rel="stylesheet">
          <meta charset="UTF-8">
          <meta
            http-equiv="Content-Security-Policy"
            content="default-src 'self' http://localhost:11434;
            img-src vscode-resource: https: data:;
            font-src vscode-webview-resource:;
            script-src 'nonce-${nonce}';style-src vscode-resource: 'unsafe-inline' http: https: data:;"
          >
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Moriarty</title>
          <style>
            body { padding: 0 }
          </style>
      </head>
      <body>
          <div id="root-panel"></div>
          <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
      </body>
    </html>`
  }
}
