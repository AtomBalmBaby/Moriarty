import * as vscode from "vscode"

import { deadline } from "../../common/deadline"
import { getNonce } from "../utils"

export type MoriartyCanvasLocation = "primary-sidebar" | "secondary-sidebar" | "editor-area" | "lower-panel"
export const MORIARTY_CANVAS_LOCATIONS: readonly MoriartyCanvasLocation[] = [
  "primary-sidebar",
  "secondary-sidebar",
  "editor-area",
  "lower-panel"
]

/**
 * The configured address of Alice's served web interface. Alice owns its
 * interface; Moriarty only hosts it, so this is an address and nothing else.
 * A local instance and a remote instance are both ordinary http(s) addresses.
 */
export const MORIARTY_ALICE_URL_SETTING = "moriarty.interface.alice.url"
export const MORIARTY_ALICE_URL_DEFAULT = "http://localhost:1701"
/** How long a reachability check waits for Alice before reporting it unavailable. */
export const MORIARTY_ALICE_PROBE_TIMEOUT_MS = 4_000

export interface AliceInterfaceProbe {
  /** The configured interface address, exactly as configured. */
  url: string
  /** The scheme and host of that address; empty when the address is unusable. */
  origin: string
  /** True when Alice answered. */
  reachable: boolean
  /** The HTTP status Alice answered with; 0 when it did not answer. */
  status: number
  /** The observed failure, in operator words; empty when Alice answered. */
  error: string
  /** Wall-clock milliseconds of this observation; 0 before the first check. */
  checkedAtMs: number
}

/** Reads the configured Alice interface address, falling back to the default. */
export function readAliceInterfaceUrl(): string {
  const configured = vscode.workspace
    .getConfiguration("moriarty.interface")
    .get<string>("alice.url", MORIARTY_ALICE_URL_DEFAULT)
    ?.trim()
  return configured && configured.length > 0 ? configured : MORIARTY_ALICE_URL_DEFAULT
}

/**
 * The origin the canvas is allowed to frame. An unusable address yields an
 * empty origin, which the content policy renders as `none`: a malformed
 * setting never widens the webview's boundary.
 */
export function aliceInterfaceOrigin(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return ""
    return parsed.origin
  } catch {
    return ""
  }
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ status: number }>

/**
 * One bounded reachability observation of Alice's served interface. Nothing is
 * invented: a timeout, a refused connection or a server error is reported as
 * the fact it is, and the caller decides how to present it.
 */
export async function probeAliceInterface(
  url: string,
  options: { timeoutMs?: number; fetchImpl?: FetchLike } = {}
): Promise<AliceInterfaceProbe> {
  const timeoutMs = options.timeoutMs ?? MORIARTY_ALICE_PROBE_TIMEOUT_MS
  const fetchImpl = options.fetchImpl ?? ((input: string, init?: { signal?: AbortSignal }) => fetch(input, init))
  const checkedAtMs = Date.now()
  const origin = aliceInterfaceOrigin(url)
  if (!origin) {
    return {
      url,
      origin: "",
      reachable: false,
      status: 0,
      error: `The configured Alice interface address "${url}" is not an http or https address.`,
      checkedAtMs
    }
  }

  const timer = deadline(timeoutMs, { reason: () => new Error("timed out") })
  try {
    const response = await fetchImpl(url, { signal: timer.signal })
    const reachable = response.status < 500
    return {
      url,
      origin,
      reachable,
      status: response.status,
      error: reachable ? "" : `Alice answered HTTP ${response.status}.`,
      checkedAtMs
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      url,
      origin,
      reachable: false,
      status: 0,
      error: `Alice did not answer: ${reason}`,
      checkedAtMs
    }
  } finally {
    timer.done()
  }
}

export interface MoriartyCanvasHosts {
  primary: MoriartyCanvasProvider
  secondary: MoriartyCanvasProvider
  editor: MoriartyCanvasProvider
  panel: MoriartyCanvasProvider
}

/**
 * The Moriarty canvas: a native VS Code view whose whole surface is Alice's
 * served web interface. Alice owns the interface and its engine communication,
 * so the canvas hosts the page and nothing else — no widgets, no composition,
 * no parallel implementation of Alice's interface.
 */
export class MoriartyCanvasProvider implements vscode.WebviewViewProvider {
  private readonly panels = new Map<string, vscode.WebviewPanel>()
  /** Open webviews the provider pushes the interface observation to. */
  private readonly liveWebviews = new Set<vscode.Webview>()
  /** The probe currently running, so a retry storm stays one observation. */
  private probe: Promise<AliceInterfaceProbe> | undefined

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly location: MoriartyCanvasLocation
  ) {}

  public resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = { enableScripts: true }
    view.webview.html = this.getHtml()
    view.webview.onDidReceiveMessage((message: unknown) => this.receive(view.webview, message), undefined, this.context.subscriptions)
    this.track(view.webview)
    void this.postState(view.webview)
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
      { enableScripts: true, retainContextWhenHidden: true }
    )
    this.panels.set("editor-area", panel)
    panel.webview.html = this.getHtml()
    panel.webview.onDidReceiveMessage((message: unknown) => this.receive(panel.webview, message), undefined, this.context.subscriptions)
    panel.onDidDispose(() => 
    {
      this.panels.delete("editor-area")
      this.forgetWebview(panel.webview)
    }, undefined, this.context.subscriptions)
    this.track(panel.webview)
    void this.postState(panel.webview)
    return panel
  }

  public closeEditor(): void {
    this.panels.get("editor-area")?.dispose()
  }

  /** Re-observe the configured interface and push it to every open canvas. */
  public async refresh(): Promise<void> {
    for (const webview of [...this.liveWebviews]) await this.postState(webview)
  }

  private track(webview: vscode.Webview): void 
  {
    this.forgetWebview(webview)
    this.liveWebviews.add(webview)
    this.context.subscriptions.push({ dispose: () => this.forgetWebview(webview) })
  }

  private forgetWebview(webview: vscode.Webview): void 
  {
    this.liveWebviews.delete(webview)
  }

  private receive(webview: vscode.Webview, message: unknown): void 
  {
    if (!message || typeof message !== "object") return
    const envelope = message as { type?: string }
    // The canvas chrome asks for one more observation, whether at startup or
    // through its retry control. Nothing else is bridged: Alice's page talks to
    // Alice's engine directly.
    if (envelope.type === "moriarty-canvas-ready" || envelope.type === "moriarty-canvas-alice-retry")
      void this.postState(webview)
  }

  /** One observation per provider, posted to the requesting canvas. */
  private async postState(webview: vscode.Webview): Promise<void> 
  {
    const url = readAliceInterfaceUrl()
    const observed = this.probe ? await this.probe : await this.observe(url)
    void webview.postMessage({ type: "moriarty-canvas-alice-state", data: observed })
  }

  /** A single in-flight observation, shared by concurrent requests. */
  private observe(url: string): Promise<AliceInterfaceProbe> 
  {
    const probe = probeAliceInterface(url)
    this.probe = probe
    const settled = () => 
    {
      if (this.probe === probe) this.probe = undefined
    }
    probe.then(settled, settled)
    return probe
  }

  /**
   * The canvas document. It carries no bundled script of its own: the only
   * script is the nonce-bound chrome that shows the observation and offers the
   * retry, and the interface itself is Alice's page, loaded from Alice.
   */
  private getHtml(): string {
    const nonce = getNonce()
    const url = readAliceInterfaceUrl()
    const origin = aliceInterfaceOrigin(url)
    const policy = [
      "default-src 'none'",
      `frame-src ${origin || "'none'"};`,
      `script-src 'nonce-${nonce}';`,
      "style-src 'unsafe-inline';",
      "img-src data:"
    ].join(" ")
    // The framed address arrives from the extension as a message and is assigned to the
    // iframe attribute there, so the page is never copied into the extension and the
    // address is never interpreted as markup.
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${policy}">
  <style>
    html, body { height: 100%; margin: 0; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); }
    #moriarty-canvas { position: absolute; inset: 0; display: flex; flex-direction: column; }
    #alice-interface { flex: 1 1 auto; width: 100%; border: 0; display: block; }
    #moriarty-canvas-unavailable { flex: 1 1 auto; display: flex; flex-direction: column; gap: 10px; justify-content: center; align-items: center; padding: 16px; text-align: center; }
    #moriarty-canvas-unavailable[hidden] { display: none; }
    #moriarty-canvas-error-detail { margin: 0; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
    #moriarty-canvas-retry { border: 1px solid var(--vscode-button-border, transparent); background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-radius: 3px; padding: 6px 14px; cursor: pointer; }
    #moriarty-canvas-retry:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  </style>
</head>
<body>
  <div id="moriarty-canvas">
    <iframe id="alice-interface" title="Alice web interface" hidden></iframe>
    <section id="moriarty-canvas-unavailable" hidden>
      <strong>Alice's web interface is unavailable</strong>
      <p id="moriarty-canvas-error-detail"></p>
      <button id="moriarty-canvas-retry" type="button">Retry</button>
    </section>
  </div>
  <script nonce="${nonce}">
    const api = acquireVsCodeApi();
    const frame = document.getElementById("alice-interface");
    const unavailable = document.getElementById("moriarty-canvas-unavailable");
    const detail = document.getElementById("moriarty-canvas-error-detail");
    const render = (data) => {
      if (data && data.reachable) {
        if (frame.getAttribute("src") !== data.url) frame.setAttribute("src", data.url);
        frame.hidden = false;
        unavailable.hidden = true;
        return;
      }
      frame.hidden = true;
      detail.textContent = data ? (data.url + " - " + (data.error || "no answer")) : "No observation yet.";
      unavailable.hidden = false;
    };
    window.addEventListener("message", (event) => {
      const message = event.data;
      if (message && message.type === "moriarty-canvas-alice-state") render(message.data);
    });
    document.getElementById("moriarty-canvas-retry").addEventListener("click", () => {
      api.postMessage({ type: "moriarty-canvas-alice-retry" });
    });
    api.postMessage({ type: "moriarty-canvas-ready" });
  </script>
</body>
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

/** Every open canvas re-reads the configured interface address. */
export function refreshAliceInterface(hosts: MoriartyCanvasHosts): void {
  for (const host of [hosts.primary, hosts.secondary, hosts.editor, hosts.panel])
    void host.refresh().catch(() => 
    {
      // A failed observation is presented by the canvas itself, never swallowed silently.
    })
}