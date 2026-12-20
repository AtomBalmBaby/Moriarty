import { useEffect, useState } from "react"

import type { NativeDiagnosticRecord, NativeEngineDiagnosticView, NativeEngineOperationalView } from "../../common/native-engine-diagnostics"
import { acquireVsCodeApiOnce } from "../vscode-api"

export interface NativeEngineDiagnosticsWidgetProps {
  instanceId: string
}



export type NativeStateCategory = "initializing" | "operational" | "error" | "shutdown" | "finished"

/**
 * Elapsed presentation: milliseconds below one second, then seconds with one
 * decimal, then minutes. Diagnostic instrument, not decoration.
 */
export const formatNativeElapsed = (milliseconds: number): string => {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "unknown"
  if (milliseconds < 1_000) return `${Math.max(0, Math.round(milliseconds))} ms`
  if (milliseconds < 60_000) return `${(milliseconds / 1_000).toFixed(1)} s`

  const minutes = Math.floor(milliseconds / 60_000)
  const seconds = Math.round((milliseconds % 60_000) / 1_000)
  return `${minutes} m ${seconds} s`
}

/**
 * Common system state classification for visual distinction. State names are
 * resolved per implementation by the engine; the reserved system range names
 * initialization, error, shutdown and finished distinctly.
 */
export const nativeStateCategory = (stateName: string): NativeStateCategory => {
  if (typeof stateName !== "string") return "operational"
  if (stateName.startsWith("system:INITIALIZING") || stateName.startsWith("system:REINITIALIZING")) return "initializing"
  if (stateName.startsWith("system:ERROR")) return "error"
  if (stateName.startsWith("system:SHUTDOWN")) return "shutdown"
  if (stateName.startsWith("system:FINISHED")) return "finished"
  return "operational"
}

export const describeNativeConnection = (view: Pick<NativeEngineDiagnosticView, "connection" | "lastRecord">): string => {
  switch (view.connection) {
    case "connected":
      return "Connected"
    case "disconnected":
      return view.lastRecord ? "Disconnected — data is stale" : "Disconnected"
    case "spawn-failed":
      return "Engine could not be started"
    default:
      return "Engine not started"
  }
}

const formatClock = (milliseconds: number): string =>
  Number.isFinite(milliseconds) && milliseconds > 0
    ? new Date(milliseconds).toLocaleTimeString()
    : "unknown"

export const isNativeEngineDiagnosticView = (value: unknown): value is NativeEngineDiagnosticView => {
  if (!value || typeof value !== "object") return false
  const view = value as Partial<NativeEngineDiagnosticView>
  if (!["not-started", "connected", "disconnected", "spawn-failed"].includes(view.connection ?? "")) return false
  if (view.lastRecord !== null && view.lastRecord !== undefined) {
    const record = view.lastRecord as Partial<NativeDiagnosticRecord>
    if (
      record.type !== "moriarty-diagnostic" ||
      typeof record.version !== "number" ||
      typeof record.sequence !== "number" ||
      !Array.isArray(record.instances) ||
      !record.engine || typeof record.engine !== "object" ||
      typeof record.engine.id !== "string" ||
      typeof record.engine.build !== "string" ||
      typeof record.engine.pid !== "number" ||
      typeof record.engine.uptimeMs !== "number" ||
      typeof record.engine.syntheticWorkload !== "boolean" ||
      !record.counts || typeof record.counts !== "object" ||
      typeof record.counts.registered !== "number" ||
      typeof record.counts.active !== "number" ||
      typeof record.counts.retired !== "number"
    ) return false
    if (!record.instances.every((instance) =>
      !!instance && typeof instance === "object" &&
      typeof instance.id === "number" &&
      typeof instance.implementation === "string" &&
      typeof instance.state === "number" &&
      typeof instance.stateName === "string" &&
      typeof instance.elapsedMs === "number" &&
      typeof instance.finished === "boolean"
    )) return false
  }
  return typeof view.receivedAtMs === "number" &&
    typeof view.disconnectedAtMs === "number" &&
    typeof view.parsedRecordCount === "number" &&
    typeof view.malformedRecordCount === "number" &&
    typeof view.oversizedLineCount === "number" &&
    Array.isArray(view.recentOutput)
}

/** Validation of the operational view: every field must be an observed fact shape. */
export const isNativeEngineOperationalView = (value: unknown): value is NativeEngineOperationalView => {
  if (!value || typeof value !== "object") return false
  const view = value as Partial<NativeEngineOperationalView>
  if (!["managed", "external"].includes(view.hostingMode ?? "")) return false
  if (typeof view.endpoint !== "string" || typeof view.participant !== "string") return false
  if (typeof view.processRunning !== "boolean") return false
  if (view.processPid !== null && typeof view.processPid !== "number") return false
  if (typeof view.processStartedAtMs !== "number") return false
  if (!["stopped", "starting", "connecting", "connected", "failure", "disconnected"].includes(view.lifecycle ?? "")) return false
  if (!["not-started", "connected", "disconnected", "spawn-failed"].includes(view.connection ?? "")) return false
  if (typeof view.lastError !== "string") return false
  if (typeof view.bridgedCapabilityCount !== "number" || typeof view.nativeCapabilityCount !== "number") return false
  return typeof view.diagnosticSubscribed === "boolean"
}

/**
 * The native engine widget: an operational overview assembled from real engine
 * facts — hosting mode, endpoint, process, connection, uptime, registered state
 * machines, capability counts and reported errors — plus a live list of state
 * machine instances. All displayed values originate from the running native
 * engine or from this extension host's own observed lifecycle; nothing here is
 * synthetic. Engine disconnection is distinguished from an empty active
 * collection, and previously observed data is visibly stale when disconnected.
 *
 * The widget subscribes through the canvas message bridge and releases the
 * subscription when removed. Removing it never terminates the engine: the
 * engine lifetime belongs to the extension host, not to any dashboard.
 */
export const NativeEngineDiagnosticsWidget = ({ instanceId }: NativeEngineDiagnosticsWidgetProps) => {
  const [view, setView] = useState<NativeEngineDiagnosticView | undefined>(undefined)
  const [operational, setOperational] = useState<NativeEngineOperationalView | undefined>(undefined)

  useEffect(() => {
    const api = acquireVsCodeApiOnce()

    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; data?: unknown } | undefined
      if (data?.type === "moriarty-native-engine-state" && isNativeEngineDiagnosticView(data.data))
        setView(data.data)
      if (data?.type === "moriarty-native-engine-operational" && isNativeEngineOperationalView(data.data))
        setOperational(data.data)
    }

    window.addEventListener("message", onMessage)
    api?.postMessage({ type: "moriarty-native-engine-watch", instanceId })

    return () => {
      window.removeEventListener("message", onMessage)
      api?.postMessage({ type: "moriarty-native-engine-unwatch", instanceId })
    }
  }, [instanceId])

  const control = (action: string) => {
    acquireVsCodeApiOnce()?.postMessage({ type: "moriarty-native-engine-control", action })
  }

  if (!view && !operational) {
    return (
      <div className="moriarty-native-engine" data-instance-id={instanceId} data-connection="awaiting">
        <div className="moriarty-native-engine-note">Awaiting engine diagnostics.</div>
      </div>
    )
  }

  const record: NativeDiagnosticRecord | null = view?.lastRecord ?? null
  const stale = view?.connection === "disconnected" && record !== null
  const engine = record?.engine
  const managed = operational?.hostingMode === "managed"
  const connection = view?.connection ?? operational?.connection ?? "not-started"

  return (
    <div
      className={`moriarty-native-engine${stale ? " moriarty-native-engine-stale" : ""}`}
      data-instance-id={instanceId}
      data-connection={connection}
    >
      <div className="moriarty-native-engine-header">
        <span className="moriarty-native-engine-title">Native Engine</span>
        {engine?.syntheticWorkload && (
          <span className="moriarty-native-engine-badge" data-role="synthetic-badge">
            SYNTHETIC WORKLOAD
          </span>
        )}
      </div>

      <div className="moriarty-native-engine-status" data-role="connection-status">
        {describeNativeConnection({ connection, lastRecord: record })}
      </div>

      {operational && (
        <div className="moriarty-native-engine-overview" data-role="operational-overview">
          <span data-role="hosting-mode">
            {managed ? "Managed engine" : "External engine"}
          </span>
          <span data-role="endpoint">{operational.endpoint}</span>
          {operational.processRunning && (
            <span data-role="process-status">Process running (pid {operational.processPid})</span>
          )}
          {!managed && operational.processRunning && (
            <span data-role="process-status-note">This extension does not own that process</span>
          )}
          <span data-role="native-capability-count">Native capabilities {operational.nativeCapabilityCount}</span>
          <span data-role="bridged-capability-count">Extension capabilities {operational.bridgedCapabilityCount}</span>
          {operational.diagnosticSubscribed && (
            <span data-role="diagnostic-subscribed">Diagnostics subscribed</span>
          )}
        </div>
      )}

      {operational?.lastError && (
        <div className="moriarty-native-engine-note moriarty-native-engine-error" data-role="engine-error">
          {operational.lastError}
        </div>
      )}

      <div className="moriarty-native-engine-controls" data-role="engine-controls">
        {managed ? (
          <>
            <button type="button" data-role="engine-start" onClick={() => control("start")}>Start</button>
            <button type="button" data-role="engine-stop" onClick={() => control("stop")}>Stop</button>
            <button type="button" data-role="engine-restart" onClick={() => control("restart")}>Restart</button>
          </>
        ) : (
          <>
            <button type="button" data-role="engine-connect" onClick={() => control("connect")}>Connect</button>
            <button type="button" data-role="engine-disconnect" onClick={() => control("disconnect")}>Disconnect</button>
          </>
        )}
        <button type="button" data-role="engine-settings" onClick={() => acquireVsCodeApiOnce()?.postMessage({ type: "moriarty-native-engine-settings" })}>
          Settings
        </button>
      </div>

      {stale && (
        <div className="moriarty-native-engine-stale-note" data-role="stale-note">
          Last record from {formatClock(view!.receivedAtMs)} — stale since {formatClock(view!.disconnectedAtMs)}
        </div>
      )}

      {view && engine && (
        <div className="moriarty-native-engine-overview" data-role="engine-overview">
          <span data-role="uptime">Uptime {formatNativeElapsed(engine.uptimeMs)}</span>
          <span data-role="registered-count">Registered {record!.counts.registered}</span>
          <span data-role="active-count">Active {record!.counts.active}</span>
          <span data-role="retired-count">Retired {record!.counts.retired}</span>
        </div>
      )}

      {view && view.connection === "disconnected" && !record && (
        <div className="moriarty-native-engine-note" data-role="no-records">
          No diagnostic records were received before disconnection.
        </div>
      )}

      {view && record && (
        <>
          <div className="moriarty-native-engine-list-title">State Machines</div>

          {record.instances.length === 0 ? (
            <div className="moriarty-native-engine-note" data-role="empty-collection">
              No active instances.
            </div>
          ) : (
            <table className="moriarty-native-engine-table" data-role="instance-table">
              <thead>
                <tr>
                  <th>Instance</th>
                  <th className="moriarty-native-engine-narrow-hide">Implementation</th>
                  <th>Current state</th>
                  <th className="moriarty-native-engine-narrow-hide">Elapsed</th>
                </tr>
              </thead>
              <tbody>
                {record.instances.map((instance) => (
                  <tr key={instance.id} data-instance-ref={String(instance.id)}>
                    <td data-role="instance-id">{instance.id}</td>
                    <td className="moriarty-native-engine-narrow-hide" data-role="instance-implementation">
                      {instance.implementation}
                    </td>
                    <td
                      className={`moriarty-native-engine-state moriarty-native-engine-state-${nativeStateCategory(instance.stateName)}`}
                      data-role="instance-state"
                    >
                      {instance.stateName}
                    </td>
                    <td className="moriarty-native-engine-narrow-hide" data-role="instance-elapsed">
                      {formatNativeElapsed(instance.elapsedMs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      {view && view.malformedRecordCount > 0 && (
        <div className="moriarty-native-engine-note" data-role="malformed-count">
          {view.malformedRecordCount} malformed record(s) skipped
        </div>
      )}
    </div>
  )
}