import fs from "node:fs"
import path from "node:path"
import * as vscode from "vscode"

import { EVENT_NAME } from "../../common/constants"
import { CONVERSATION_STORAGE_KEY } from "../../common/constants/storage"
import { logger } from "../../common/logger"
import type { Conversation } from "../../common/types"
import { redactLiveObservationPayload } from "../live-observation"
import { liveObservationHub } from "../live-observation-hub"
import { ExtensionBridge } from "../messaging/bridge"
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

  public constructor(private readonly _context: vscode.ExtensionContext) 
{
    liveObservationHub.configureReplayStorage(_context)
  }

  public createOrShow(): void 
{
    if (this._panel) 
{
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
    this._bridge.handle(EVENT_NAME.moriartyUiLabReady, () => liveObservationHub.snapshot())
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetUnfiltered, () =>
      liveObservationHub.unfilteredSnapshot()
    )
    this._bridge.handle(EVENT_NAME.moriartyUiLabSetObservationFilter, (config) => 
{
      liveObservationHub.setFilterConfig(config)
    })
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetObservationMetrics, () =>
      liveObservationHub.metrics()
    )
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetHistory, () => this.getHistorySummaries())
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetHistoryConversation, (id) =>
      this.getHistoryConversation(id)
    )
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetReplayFixtures, () =>
      liveObservationHub.replayFixtureSummaries()
    )
    this._bridge.handle(EVENT_NAME.moriartyUiLabGetReplayFixture, (id) =>
      liveObservationHub.replayFixtureById(id)
    )
    this._bridge.handle(EVENT_NAME.moriartyUiLabExportRecording, async () => 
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
    this._bridge.handle(EVENT_NAME.moriartyUiLabCopyRecording, async () => 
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
    this._bridge.handle(EVENT_NAME.moriartyUiLabImportRecording, async () => 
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
        if (data.byteLength > 25 * 1024 * 1024) 
{
          trace("file rejected: too large")
          return { imported: false, error: "Recording is too large.", ...(debugImport ? { diagnostics } : {}) }
        }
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
    this._unsubscribe = liveObservationHub.subscribe(this._bridge)

    this._panel.onDidDispose(
      () => 
{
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
