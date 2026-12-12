import * as vscode from "vscode"

import { ACTIVE_CONVERSATION_STORAGE_KEY } from "../../common/constants"
import type { UiFrameworkWidgetManager } from "../ui-framework/widget-manager"
import { getNonce } from "../utils"
import type { SidebarProvider } from "./sidebar"

export class MoriartyCanvasProvider implements vscode.WebviewViewProvider {
  private readonly panels = new Map<string, vscode.WebviewPanel>()

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly sidebar: SidebarProvider,
    private readonly manager?: UiFrameworkWidgetManager
  ) {}

  public resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri]
    }
    view.webview.html = this.getHtml(view.webview)
    view.webview.onDidReceiveMessage((message: unknown) => this.receive(view.webview, message), undefined, this.context.subscriptions)
  }

  public openPrimary(): void {
    void vscode.commands.executeCommand("moriarty.canvas.primary.focus")
  }

  public openSecondary(): void {
    void vscode.commands.executeCommand("moriarty.canvas.primary.focus").then(() =>
      vscode.commands.executeCommand("workbench.action.moveViewToSecondarySideBar", "moriarty.canvas.primary")
    )
  }

  public openPanel(): void {
    void vscode.commands.executeCommand("moriarty.canvas.panel.focus")
  }

  public openEditor(): vscode.WebviewPanel {
    const existing = this.panels.get("editor")
    if (existing) {
      existing.reveal(vscode.ViewColumn.Beside)
      return existing
    }
    const panel = vscode.window.createWebviewPanel(
      "moriartyCanvasEditor",
      "Moriarty Canvas",
      vscode.ViewColumn.Beside,
      { enableScripts: true, localResourceRoots: [this.context.extensionUri], retainContextWhenHidden: true }
    )
    this.panels.set("editor", panel)
    panel.webview.html = this.getHtml(panel.webview)
    panel.webview.onDidReceiveMessage((message: unknown) => this.receive(panel.webview, message), undefined, this.context.subscriptions)
    panel.onDidDispose(() => this.panels.delete("editor"), undefined, this.context.subscriptions)
    return panel
  }

  private receive(webview: vscode.Webview, message: unknown): void {
    if (!message || typeof message !== "object") return
    const envelope = message as { type?: string; instanceId?: string }
    if (envelope.type === "moriarty-canvas-ready") {
      this.postState(webview)
      return
    }
    if (!this.manager) {
      this.postState(webview)
      return
    }
    if (envelope.type === "moriarty-canvas-add") {
      const occupied = new Set(this.manager.layoutsSnapshot().map((layout) => layout.instanceId))
      let count = this.manager.layoutsSnapshot().length + 1
      let instanceId = `canvas-widget-${count}`
      while (occupied.has(instanceId)) {
        count += 1
        instanceId = `canvas-widget-${count}`
      }
      this.manager.create(instanceId, "widget-one", "primary-sidebar")
    }
    if (envelope.type === "moriarty-canvas-remove" && envelope.instanceId)
      this.manager.remove(envelope.instanceId)
    if (envelope.type === "moriarty-canvas-reopen" && envelope.instanceId)
      this.manager.reopen(envelope.instanceId)
    this.postState(webview)
  }

  private postState(webview: vscode.Webview): void {
    const conversation = this.context.globalState.get(ACTIVE_CONVERSATION_STORAGE_KEY)
    void webview.postMessage({
      type: "moriarty-canvas-state",
      data: {
        activeConversationId: conversation && typeof conversation === "object" && "id" in conversation
          ? String((conversation as { id: unknown }).id)
          : undefined,
        layouts: this.manager?.layoutsSnapshot() ?? []
      }
    })
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce()
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "out", "canvas.js")).with({ query: `v=${nonce}` })
    const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "assets", "codicon.css"))
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src vscode-resource: https: data:; font-src vscode-webview-resource:; script-src 'nonce-${nonce}'; style-src vscode-resource: 'unsafe-inline' http: https: data:;">
  <link href="${cssUri}" rel="stylesheet">
  <style>
    html, body, #moriarty-canvas { width: 100%; height: 100%; margin: 0; }
    .moriarty-canvas { height: 100%; display: flex; flex-direction: column; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); }
    .moriarty-canvas-header { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; border-bottom: 1px solid var(--vscode-panel-border); }
    .moriarty-canvas-header button { color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; padding: 6px 10px; }
    .moriarty-canvas-grid { flex: 1; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; align-content: start; padding: 12px; }
    .moriarty-canvas-empty { grid-column: 1 / -1; min-height: 180px; display: grid; place-items: center; border: 1px dashed var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
    .moriarty-canvas-widget { min-height: 120px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-editorWidget-background); padding: 12px; }
  </style>
</head>
<body><div id="moriarty-canvas"></div><script nonce="${nonce}" type="module" src="${scriptUri}"></script></body>
</html>`
  }
}
