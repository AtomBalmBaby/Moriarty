import type { ChildProcess } from "node:child_process"
import { spawn } from "node:child_process"

import type { Logger } from "../../common/logger"
import { uiFrameworkPipeline } from "../ui-framework/pipeline-hub"

export type OperationNotificationEvent = "completed" | "failed" | "step-limit" | "approval-required" | "paused" | "repetition"

export interface OperationNotification {
  event: OperationNotificationEvent
  projectId: string
  conversationId: string
  timestamp: string
  status: string
}

export type DesktopNotificationMode = "off" | "windowNotFocused" | "always"

export interface OperationNotificationConfig {
  enabled: boolean
  executable: string
  args: string[]
  events: OperationNotificationEvent[]
  desktopMode?: DesktopNotificationMode
  desktopEvents?: OperationNotificationEvent[]
  windowFocused?: boolean
  remoteHost?: boolean
}

export interface OperationNotificationSettings {
  get<T>(section: string, defaultValue: T): T
}

export const operationNotificationConfig = (
  workspaceTrusted: boolean,
  settings: OperationNotificationSettings,
  windowFocused: boolean,
  remoteHost: boolean
): OperationNotificationConfig => ({
  enabled: workspaceTrusted && settings.get<boolean>("operationNotifications.enabled", false),
  executable: workspaceTrusted ? settings.get<string>("operationNotifications.executable", "") : "",
  args: workspaceTrusted ? settings.get<string[]>("operationNotifications.args", []) : [],
  events: settings.get<OperationNotificationEvent[]>("operationNotifications.events", ["completed", "failed", "step-limit", "approval-required", "paused", "repetition"]),
  desktopMode: settings.get<"off" | "windowNotFocused" | "always">("operationNotifications.desktopMode", "off"),
  desktopEvents: settings.get<OperationNotificationEvent[]>("operationNotifications.desktopEvents", ["completed", "failed", "step-limit", "approval-required", "paused", "repetition"]),
  windowFocused,
  remoteHost
})

export const buildOperationNotification = (
  event: OperationNotificationEvent,
  projectId: string,
  conversationId: string,
  status: string,
  now: () => Date = () => new Date()
): OperationNotification => ({ event, projectId, conversationId, timestamp: now().toISOString(), status: status.slice(0, 240) })

export const notifyApprovalRequired = (
  notifier: OperationNotifier,
  operationId: string,
  approvalRequestId: string,
  projectId: string,
  conversationId: string
): void => 
{
  notifier.notify(`${operationId}:approval:${approvalRequestId}`, "approval-required", projectId, conversationId, "Operation requires user approval")
}
export const notifyOperationTerminal = (
  notifier: OperationNotifier,
  operationId: string,
  outcome: "completed" | "failed" | "cancelled" | "paused",
  projectId: string,
  conversationId: string,
  options: { paused?: boolean; stepLimit?: boolean; reason?: string } = {}
  ): void =>
{
  const event: OperationNotificationEvent = outcome === "paused" || options.paused
    ? "paused"
    : options.stepLimit
      ? "step-limit"
      : outcome === "completed"
        ? "completed"
        : options.reason === "repetition-detected"
          ? "repetition"
          : "failed"
  const status = event === "paused"
    ? "Operation paused: recovery can continue manually"
    : event === "step-limit"
      ? "Operation reached its step limit"
    : event === "repetition"
      ? "Operation stopped: the model output was pathologically repetitive; raise or adjust the repetition thresholds, or retry"
    : event === "failed"
      ? "Operation failed or was cancelled"
      : "Operation completed successfully"
  notifier.notify(operationId, event, projectId, conversationId, status)
}


export class OperationNotifier 
{
  private readonly delivered = new Set<string>()

  constructor(
    private readonly config: () => OperationNotificationConfig,
    private readonly logger: Pick<Logger, "error">,
    private readonly execute: (executable: string, args: string[], payload: string) => Promise<void> = spawnNotification,
    private readonly executeDesktop: (title: string, message: string) => Promise<void> = spawnDesktopNotification
  ) 
{}

  notify(occurrenceId: string, event: OperationNotificationEvent, projectId: string, conversationId: string, status: string): void 
{
    const settings = this.config()
    const key = `${occurrenceId}:${event}`
    if (this.delivered.has(key)) return
    uiFrameworkPipeline.publish({
      source: "live",
      producerId: `notification:${key}`,
      category: "operation.notification",
      role: "notification",
      lifecycle: event === "completed"
        ? "completed"
        : event === "failed"
          ? "failed"
          : "updated",
      title: "Operation notification",
      description: event,
      payload: {
        event,
        projectId,
        conversationId,
        status,
        deliveredExternally: settings.enabled && !!settings.executable.trim() && settings.events.includes(event),
        deliveredDesktop: settings.desktopMode !== undefined &&
          settings.desktopMode !== "off" &&
          !!settings.desktopEvents?.includes(event) &&
          (settings.desktopMode === "always" || settings.windowFocused === false)
      }
    })
    const external = settings.enabled && !!settings.executable.trim() && settings.events.includes(event)
    const desktop = settings.desktopMode !== undefined && settings.desktopMode !== "off" &&
      settings.desktopEvents?.includes(event) && (settings.desktopMode === "always" || settings.windowFocused === false)
    if (!external && !desktop) return
    this.delivered.add(key)
    const payload = JSON.stringify(buildOperationNotification(event, projectId, conversationId, status))
    if (external) 
{
      void Promise.resolve().then(() => this.execute(settings.executable, settings.args, payload)).catch((error: unknown) => 
{
        this.logger.error(`[Operation notification] ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    if (desktop) 
{
      const title = `Moriarty — ${projectName(projectId)}`
      if (settings.remoteHost) 
{
        this.logger.error("[Operation notification] Local desktop notifications are unavailable from a remote extension host")
      }
 else 
{
        void Promise.resolve().then(() => this.executeDesktop(title, status)).catch((error: unknown) => 
{
          this.logger.error(`[Desktop notification] ${error instanceof Error ? error.message : String(error)}`)
        })
      }
    }
  }
}

const projectName = (identity: string): string => identity.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || identity || "Workspace"

export const spawnDesktopNotification = (title: string, message: string): Promise<void> => 
{
  if (process.platform !== "linux") return Promise.reject(new Error(`Desktop notifications are unsupported on ${process.platform}`))
  return new Promise((resolve, reject) => 
{
    const child = spawn("notify-send", [title, message], { stdio: "ignore", shell: false, windowsHide: true })
    child.once("error", reject)
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`notify-send exited with code ${code}`)))
  })
}

const spawnNotification = (executable: string, args: string[], payload: string): Promise<void> => new Promise((resolve, reject) => 
{
  const child: ChildProcess = spawn(executable, args, { stdio: ["pipe", "ignore", "ignore"], shell: false, windowsHide: true })
  child.once("error", reject)
  child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`notification process exited with code ${code}`)))
  child.stdin?.end(payload)
})
