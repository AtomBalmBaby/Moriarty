import * as vscode from "vscode"

import { ACTIVE_CONVERSATION_STORAGE_KEY } from "../../common/constants"
import type { UiFrameworkCanvas, UiFrameworkWidgetManager } from "../ui-framework/widget-manager"
import { getNonce } from "../utils"

export type MoriartyCanvasLocation = "primary-sidebar" | "secondary-sidebar" | "editor-area" | "lower-panel"
export const MORIARTY_CANVAS_LOCATIONS: readonly MoriartyCanvasLocation[] = [
  "primary-sidebar",
  "secondary-sidebar",
  "editor-area",
  "lower-panel"
]
export interface MoriartyCanvasHosts {
  primary: MoriartyCanvasProvider
  secondary: MoriartyCanvasProvider
  editor: MoriartyCanvasProvider
  panel: MoriartyCanvasProvider
}
export function canvasLocationFor(location: MoriartyCanvasLocation): UiFrameworkCanvas {
  return location
}
export class MoriartyCanvasProvider implements vscode.WebviewViewProvider {
  private readonly panels = new Map<string, vscode.WebviewPanel>()

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly manager: UiFrameworkWidgetManager | undefined,
    private readonly location: MoriartyCanvasLocation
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
    if (this.location !== "primary-sidebar") return
    void vscode.commands.executeCommand("moriarty.canvas.primary.focus")
  }

  public openSecondary(): void {
    if (this.location !== "secondary-sidebar") return
    void vscode.commands.executeCommand("moriarty.canvas.secondary.focus").then(() =>
      vscode.commands.executeCommand("workbench.action.moveViewToSecondarySideBar", "moriarty.canvas.secondary")
    )
  }

  public openPanel(): void {
    if (this.location !== "lower-panel") return
    void vscode.commands.executeCommand("moriarty.canvas.panel.focus")
  }

  public openEditor(): vscode.WebviewPanel {
    if (this.location !== "editor-area")
      throw new Error("Editor opening is only supported by the editor-area canvas provider.")
    const existing = this.panels.get("editor-area")
    if (existing) {
      existing.reveal(vscode.ViewColumn.Beside)
      return existing
    }
    const panel = vscode.window.createWebviewPanel(
      "moriartyCanvasEditor",
      "Moriarty Canvas - Editor",
      vscode.ViewColumn.Beside,
      { enableScripts: true, localResourceRoots: [this.context.extensionUri], retainContextWhenHidden: true }
    )
    this.panels.set("editor-area", panel)
    panel.webview.html = this.getHtml(panel.webview)
    panel.webview.onDidReceiveMessage((message: unknown) => this.receive(panel.webview, message), undefined, this.context.subscriptions)
    panel.onDidDispose(() => this.panels.delete("editor-area"), undefined, this.context.subscriptions)
    return panel
  }

  public closeEditor(): void {
    this.panels.get("editor-area")?.dispose()
  }

  private receive(webview: vscode.Webview, message: unknown): void {
    if (!message || typeof message !== "object") return
    const envelope = message as { type?: string; instanceId?: string; typeId?: string }
    if (envelope.type === "moriarty-canvas-ready") {
      this.postState(webview)
      return
    }
    if (!this.manager) {
      this.postState(webview)
      return
    }
    if (envelope.type === "moriarty-canvas-add") {
      const localLayouts = this.manager.layoutsSnapshot().filter((layout) => layout.canvas === this.location)
      const occupied = new Set(this.manager.layoutsSnapshot().map((layout) => layout.instanceId))
      let count = localLayouts.length + 1
      let instanceId = `canvas-widget-${this.location}-${count}`
      while (occupied.has(instanceId)) {
        count += 1
        instanceId = `canvas-widget-${this.location}-${count}`
      }
      const knownTypes = new Set(this.manager.discovery().types.map((type) => type.id))
      const typeId = typeof envelope.typeId === "string" && knownTypes.has(envelope.typeId)
        ? envelope.typeId
        : "widget-one"
      this.manager.create(instanceId, typeId, canvasLocationFor(this.location))
    }
    if (envelope.type === "moriarty-canvas-remove" && envelope.instanceId)
      this.manager.remove(envelope.instanceId)
    if (envelope.type === "moriarty-canvas-reopen" && envelope.instanceId)
      this.manager.reopen(envelope.instanceId)
    this.postState(webview)
  }

  private postState(webview: vscode.Webview): void {
    const conversation = this.context.globalState.get(ACTIVE_CONVERSATION_STORAGE_KEY)
    const layouts = this.manager?.layoutsSnapshot().filter((layout) => layout.canvas === this.location) ?? []
    void webview.postMessage({
      type: "moriarty-canvas-state",
      data: {
        canvasLocation: this.location,
        activeConversationId: conversation && typeof conversation === "object" && "id" in conversation
          ? String((conversation as { id: unknown }).id)
          : undefined,
        types: this.manager?.discovery().types ?? [],
        layouts: layouts.map((layout) => ({
          ...layout,
          typeId: this.manager?.typeId(layout.instanceId) ?? "widget-one"
        }))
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
    .moriarty-canvas-controls { display: flex; justify-content: flex-end; align-items: center; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--vscode-panel-border); }
    .moriarty-canvas-controls select { color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); border: 1px solid var(--vscode-dropdown-border); padding: 4px 6px; }
    .moriarty-canvas-controls button { color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; padding: 6px 10px; cursor: pointer; }
    .moriarty-canvas-menu-root { position: relative; }
    .moriarty-canvas-menu-gear { color: var(--vscode-foreground); background: transparent; border: 0; padding: 4px 6px; cursor: pointer; opacity: 0.6; }
    .moriarty-canvas-menu-gear:hover, .moriarty-canvas-menu-gear[aria-expanded="true"] { opacity: 1; background: var(--vscode-editorWidget-background); }
    .moriarty-canvas-menu { position: absolute; top: calc(100% + 4px); right: 0; z-index: 10; min-width: 180px; background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); padding: 4px 0; display: flex; flex-direction: column; }
    .moriarty-canvas-menu-item { text-align: left; color: var(--vscode-foreground); background: transparent; border: 0; padding: 5px 10px; cursor: pointer; font: inherit; }
    .moriarty-canvas-menu-item:hover:not([disabled]) { background: var(--vscode-list-hoverBackground); }
    .moriarty-canvas-menu-item[disabled] { opacity: 0.45; cursor: default; }
    .moriarty-canvas-menu-children { padding-left: 14px; border-left: 1px solid var(--vscode-panel-border); margin-left: 10px; }
    .moriarty-canvas-grid { flex: 1; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; align-content: start; padding: 12px; overflow: auto; }
    .moriarty-canvas-empty { grid-column: 1 / -1; min-height: 180px; display: grid; place-items: center; border: 1px dashed var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
    .moriarty-canvas-widget { min-height: 120px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-editorWidget-background); padding: 12px; container-type: inline-size; display: flex; flex-direction: column; }
    .moriarty-canvas-widget-placeholder { flex: 1; display: flex; flex-direction: column; gap: 6px; }
    .moriarty-canvas-widget-remove { align-self: flex-end; margin-top: auto; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 0; padding: 4px 8px; cursor: pointer; }
    .moriarty-clock { flex: 1; display: flex; align-items: center; justify-content: center; min-height: 0; overflow: hidden; }
    .moriarty-clock-time { font-variant-numeric: tabular-nums; font-weight: 600; font-size: clamp(1.25rem, 22cqi, 3rem); letter-spacing: 0.02em; }
  </style>
</head>
<body><div id="moriarty-canvas"></div><script nonce="${nonce}" type="module" src="${scriptUri}"></script></body>
</html>`
  }
}
export function applyMoriartyCanvasLocations(hosts: MoriartyCanvasHosts): void {
  const locations = vscode.workspace.getConfiguration("moriarty.interface").get<MoriartyCanvasLocation[]>("canvas.locations", ["primary-sidebar"])
  const enabled = new Set(locations.filter((location) => MORIARTY_CANVAS_LOCATIONS.includes(location)))

  void vscode.commands.executeCommand("setContext", "moriarty.canvas.primaryEnabled", enabled.has("primary-sidebar"))
  void vscode.commands.executeCommand("setContext", "moriarty.canvas.secondaryEnabled", enabled.has("secondary-sidebar"))
  void vscode.commands.executeCommand("setContext", "moriarty.canvas.editorEnabled", enabled.has("editor-area"))
  void vscode.commands.executeCommand("setContext", "moriarty.canvas.panelEnabled", enabled.has("lower-panel"))

  if (enabled.has("primary-sidebar")) hosts.primary.openPrimary()
  if (enabled.has("secondary-sidebar")) hosts.secondary.openSecondary()
  if (enabled.has("editor-area")) hosts.editor.openEditor()
  else hosts.editor.closeEditor()
  if (enabled.has("lower-panel")) hosts.panel.openPanel()
}
