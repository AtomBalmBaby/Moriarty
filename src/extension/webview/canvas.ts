import * as vscode from "vscode"

import { ACTIVE_CONVERSATION_STORAGE_KEY } from "../../common/constants"
import type { UiFrameworkCanvas, UiFrameworkWidgetManager } from "../ui-framework/widget-manager"
import type { NativeEngineDiagnosticHost } from "../native-engine/native-engine-host"
import { getNonce } from "../utils"
import { MORIARTY_CANVAS_STYLES } from "./canvas-styles"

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
  /** Open webviews, each with the layout observation that keeps it current. */
  private readonly liveWebviews = new Map<vscode.Webview, () => void>()
  /** Webviews currently watching the native engine diagnostic stream. */
  private readonly nativeWatchers = new Map<vscode.Webview, Set<string>>()

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly manager: UiFrameworkWidgetManager | undefined,
    private readonly location: MoriartyCanvasLocation,
    private readonly nativeEngineHost?: NativeEngineDiagnosticHost
  ) {
    // Diagnostic pushes reach watching webviews. Removing a widget only
    // removes its subscription and never stops the engine.
    this.nativeEngineHost?.subscribe(() => this.postNativeStateToWatchers())
    // Inference view pushes reach watching webviews through the same bridge.
    this.nativeEngineHost?.inference().subscribe(() => this.postNativeStateToWatchers())
    // Session, context and native chat views use the same bridge.
    this.nativeEngineHost?.sessionContext().subscribe(() => this.postNativeStateToWatchers())
    this.nativeEngineHost?.agentChat().subscribe(() => this.postNativeStateToWatchers())
  }

  public resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri]
    }
    view.webview.html = this.getHtml(view.webview)
    view.webview.onDidReceiveMessage((message: unknown) => this.receive(view.webview, message), undefined, this.context.subscriptions)
    this.observeLayouts(view.webview)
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
    panel.onDidDispose(() => 
    {
      this.panels.delete("editor-area")
      this.forgetWebview(panel.webview)
    }, undefined, this.context.subscriptions)
    this.observeLayouts(panel.webview)
    return panel
  }

  public closeEditor(): void {
    this.panels.get("editor-area")?.dispose()
  }

  /**
   * Keeps an open canvas current: a layout changed underneath it — by another
   * canvas, by the Agent Bench host relocating a widget, or by a removal — is
   * posted to it instead of leaving a stale canvas on screen.
   */
  private observeLayouts(webview: vscode.Webview): void 
  {
    if (!this.manager) return
    this.forgetWebview(webview)
    const release = this.manager.onDidChange(() => 
    {
      if (this.liveWebviews.has(webview)) this.postState(webview)
    })
    this.liveWebviews.set(webview, release)
    this.context.subscriptions.push({
      dispose: () => this.forgetWebview(webview)
    })
  }

  private forgetWebview(webview: vscode.Webview): void 
  {
    const release = this.liveWebviews.get(webview)
    this.liveWebviews.delete(webview)
      this.nativeWatchers.delete(webview)
    release?.()
  }

  private receive(webview: vscode.Webview, message: unknown): void 
  {
    if (!message || typeof message !== "object") return
    const envelope = message as { type?: string; instanceId?: string; typeId?: string; action?: string; requestId?: string; options?: unknown }
    if (envelope.type === "moriarty-canvas-ready") {
      this.postState(webview)
      return
    }
    if (envelope.type === "moriarty-native-engine-watch" && envelope.instanceId) {
      let instanceIds = this.nativeWatchers.get(webview)
      if (!instanceIds) {
        instanceIds = new Set<string>()
        this.nativeWatchers.set(webview, instanceIds)
      }
      instanceIds.add(envelope.instanceId)
      this.postNativeState(webview)
      return
    }
    if (envelope.type === "moriarty-native-engine-unwatch" && envelope.instanceId) {
      this.nativeWatchers.get(webview)?.delete(envelope.instanceId)
      if (this.nativeWatchers.get(webview)?.size === 0) this.nativeWatchers.delete(webview)
      return
    }
    if (envelope.type === "moriarty-native-engine-control" && this.nativeEngineHost)
    {
      this.handleNativeEngineControl(envelope.action ?? "")
      return
    }
    if (envelope.type === "moriarty-native-engine-settings")
    {
      void vscode.commands.executeCommand("workbench.action.openSettings", "moriarty.nativeEngine")
      return
    }
    if (envelope.type === "moriarty-native-engine-inference-watch" && envelope.instanceId)
    {
      // The inference widget watches through the same native watcher set; the
      // canvas posts the inference state alongside the diagnostic state.
      let instanceIds = this.nativeWatchers.get(webview)
      if (!instanceIds)
      {
        instanceIds = new Set<string>()
        this.nativeWatchers.set(webview, instanceIds)
      }
      instanceIds.add(envelope.instanceId)
      this.postNativeState(webview)
      return
    }
    if (envelope.type === "moriarty-native-engine-inference-unwatch" && envelope.instanceId)
    {
      this.nativeWatchers.get(webview)?.delete(envelope.instanceId)
      if (this.nativeWatchers.get(webview)?.size === 0) this.nativeWatchers.delete(webview)
      return
    }
    if (envelope.type === "moriarty-native-engine-inference-action")
    {
      this.handleNativeInferenceAction(envelope)
      return
    }

    if (envelope.type === "moriarty-native-session-watch" && envelope.instanceId)
    {
      // The session widget watches through the same native watcher set; the
      // canvas posts the session state alongside the diagnostic state.
      let instanceIds = this.nativeWatchers.get(webview)
      if (!instanceIds)
      {
        instanceIds = new Set<string>()
        this.nativeWatchers.set(webview, instanceIds)
      }
      instanceIds.add(envelope.instanceId)
      this.postNativeState(webview)
      return
    }
    if (envelope.type === "moriarty-native-session-unwatch" && envelope.instanceId)
    {
      this.nativeWatchers.get(webview)?.delete(envelope.instanceId)
      if (this.nativeWatchers.get(webview)?.size === 0) this.nativeWatchers.delete(webview)
      return
    }
    if (envelope.type === "moriarty-native-session-action")
    {
      this.handleNativeSessionAction(envelope)
      return
    }
    if (envelope.type === "moriarty-native-agent-chat-watch" && envelope.instanceId)
    {
      let instanceIds = this.nativeWatchers.get(webview)
      if (!instanceIds)
      {
        instanceIds = new Set<string>()
        this.nativeWatchers.set(webview, instanceIds)
      }
      instanceIds.add(envelope.instanceId)
      this.postNativeState(webview)
      return
    }
    if (envelope.type === "moriarty-native-agent-chat-unwatch" && envelope.instanceId)
    {
      this.nativeWatchers.get(webview)?.delete(envelope.instanceId)
      if (this.nativeWatchers.get(webview)?.size === 0) this.nativeWatchers.delete(webview)
      return
    }
    if (envelope.type === "moriarty-native-agent-chat-action")
    {
      void this.handleNativeAgentChatAction(envelope)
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
    if (envelope.type === "moriarty-canvas-remove" && envelope.instanceId) {
      this.manager.remove(envelope.instanceId)
      this.nativeWatchers.get(webview)?.delete(envelope.instanceId)
      if (this.nativeWatchers.get(webview)?.size === 0) this.nativeWatchers.delete(webview)
    }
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

  /** Push the current diagnostic and operational views to one watching webview. */
  private postNativeState(webview: vscode.Webview): void {
    if (!this.nativeEngineHost || !this.nativeWatchers.has(webview)) return
    void webview.postMessage({
      type: "moriarty-native-engine-state",
      data: this.nativeEngineHost.view()
    })
    void webview.postMessage({
      type: "moriarty-native-engine-operational",
      data: this.nativeEngineHost.operational()
    })
    const service = this.nativeEngineHost.inference()
    void webview.postMessage({
      type: "moriarty-native-engine-inference-state",
      data: {
        ...service.view(),
        providers: this.nativeEngineHost.providerCatalog().map((entry) => ({
          id: entry.id,
          label: entry.label,
          model: entry.model,
          type: entry.type
        }))
      }
    })

    const sessionService = this.nativeEngineHost.sessionContext()
    void webview.postMessage({
      type: "moriarty-native-session-state",
      data: sessionService.view()
    })
    const chatService = this.nativeEngineHost.agentChat()
    const chatProviders = this.nativeEngineHost.providerCatalog().map((entry) => ({
      id: entry.id,
      label: entry.label,
      model: entry.model,
      type: entry.type
    }))
    chatService.setProviderCatalog(chatProviders)
    const chatView = chatService.viewSnapshot()
    void webview.postMessage({
      type: "moriarty-native-agent-chat-state",
      data: chatView
    })
  }

  /** Apply one dashboard control request to the engine host. */
  private handleNativeEngineControl(action: string): void {
    const host = this.nativeEngineHost
    if (!host) return

    switch (action)
    {
      case "start":
        host.start()
        break
      case "stop":
        host.stop()
        break
      case "restart":
        host.restart()
        break
      case "connect":
        host.connect()
        break
      case "disconnect":
        host.disconnect()
        break
      default:
        break
    }
  }

  /** Apply one operator inference control request through the inference service. */
  private handleNativeInferenceAction(envelope: { action?: string; requestId?: string; options?: unknown }): void
  {
    const host = this.nativeEngineHost
    if (!host) return

    const service = host.inference()

    if (envelope.action === "submit")
    {
      const options = (envelope.options ?? {}) as Record<string, unknown>

      service.submit({
        prompt: typeof options.prompt === "string" ? options.prompt : "",
        provider: typeof options.provider === "string" ? options.provider : undefined,
        model: typeof options.model === "string" ? options.model : undefined,
        system: typeof options.system === "string" ? options.system : undefined,
        temperature: typeof options.temperature === "number" ? options.temperature : undefined,
        maxTokens: typeof options.maxTokens === "number" ? options.maxTokens : undefined,
        includeTools: typeof options.includeTools === "boolean" ? options.includeTools : undefined,
        contextTokens: typeof options.contextTokens === "number" ? options.contextTokens : undefined
      })
      return
    }

    if (envelope.action === "cancel" && typeof envelope.requestId === "string")
      service.cancel(envelope.requestId)
  }

  /** Apply one operator session control request through the session service. */
  private handleNativeSessionAction(envelope: { action?: string; options?: unknown }): void
  {
    const host = this.nativeEngineHost
    if (!host) return

    const service = host.sessionContext()
    const options = (envelope.options ?? {}) as Record<string, unknown>

    switch (envelope.action ?? "")
    {
      case "select":
        service.selectSession(typeof options.sessionId === "string" ? options.sessionId : "")
        break
      case "refresh":
        void service.refresh()
        break
      case "rebuild":
        service.rebuild({
          budgetTokens: typeof options.budgetTokens === "number" ? options.budgetTokens : undefined,
          capacityTokens: typeof options.capacityTokens === "number" ? options.capacityTokens : undefined,
          reserveTokens: typeof options.reserveTokens === "number" ? options.reserveTokens : undefined,
          promote: typeof options.promote === "boolean" ? options.promote : undefined
        })
        break
      case "promote":
        service.promote()
        break
      case "optimize":
        service.optimize()
        break
      case "prepare-handoff":
        service.prepareHandoff(
          typeof options.report === "string" ? options.report : "",
          options.requestReport === true,
          typeof options.provider === "string" ? options.provider : "",
          typeof options.model === "string" ? options.model : ""
        )
        break
      case "activate-handoff":
        service.activateHandoff(
          typeof options.handoffId === "string" ? options.handoffId : "",
          {
            budgetTokens: typeof options.budgetTokens === "number" ? options.budgetTokens : undefined,
            capacityTokens: typeof options.capacityTokens === "number" ? options.capacityTokens : undefined,
            reserveTokens: typeof options.reserveTokens === "number" ? options.reserveTokens : undefined
          }
        )
        break
      default:
        break
    }
  }

  private async handleNativeAgentChatAction(envelope: { action?: string; options?: unknown }): Promise<void>
  {
    const host = this.nativeEngineHost
    if (!host) return
    const service = host.agentChat()
    const options = (envelope.options ?? {}) as Record<string, unknown>
    switch (envelope.action ?? "")
    {
      case "create": await service.createSession(typeof options.title === "string" ? options.title : ""); break
      case "select": await service.selectSession(typeof options.sessionId === "string" ? options.sessionId : ""); break
      case "submit": await service.submit(typeof options.content === "string" ? options.content : ""); break
      case "pause": await service.pause(); break
      case "resume": await service.resume(); break
      case "stop": await service.stop(); break
      case "cancel": await service.cancel(); break
      case "pending-send": await service.pendingSend(typeof options.invocationId === "string" ? options.invocationId : ""); break
      case "pending-withhold": await service.pendingWithhold(typeof options.invocationId === "string" ? options.invocationId : ""); break
      case "pending-delete": await service.pendingDelete(typeof options.invocationId === "string" ? options.invocationId : ""); break
      case "pending-delete-all": await service.pendingDeleteAll(); break
      case "provider": await service.setProvider(typeof options.provider === "string" ? options.provider : "", typeof options.model === "string" ? options.model : ""); break
      case "refresh": await service.refresh(); break
    }
  }
  private postNativeStateToWatchers(): void {
    for (const webview of this.nativeWatchers.keys()) this.postNativeState(webview)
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
  <style>${MORIARTY_CANVAS_STYLES}</style>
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
