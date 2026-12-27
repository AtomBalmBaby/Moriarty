import { useEffect, useState } from "react"

import {
  type NativeSessionContextView,
  isNativeSessionContextView
} from "../../common/native-session-context"
import { acquireVsCodeApiOnce } from "../vscode-api"

export interface NativeSessionContextWidgetProps {
  instanceId: string
}

/**
 * The operator session and context management widget. It presents session
 * identity, committed record counts, active and candidate context revisions
 * and consumption, budget headroom, optimization decisions with their
 * measured/estimated distinction, handoff history and NOW information.
 *
 * Operator controls request reconstruction, candidate promotion and a
 * session-preserving handoff; those operations are distinct and are never
 * conflated. Every displayed value originates from the native engine's
 * settled results over the existing protocol connection; nothing here is
 * synthetic. Estimated consumption is labelled as an estimate. The widget
 * subscribes through the canvas message bridge and releases the subscription
 * when removed; removing it never terminates the engine.
 */
export const NativeSessionContextWidget = ({ instanceId }: NativeSessionContextWidgetProps) =>
{
  const [view, setView] = useState<NativeSessionContextView | undefined>(undefined)

  const [sessionId, setSessionId] = useState("")
  const [budgetTokens, setBudgetTokens] = useState("")
  const [capacityTokens, setCapacityTokens] = useState("")
  const [reserveTokens, setReserveTokens] = useState("")
  const [promote, setPromote] = useState(false)
  const [handoffId, setHandoffId] = useState("")
  const [handoffReport, setHandoffReport] = useState("")
  const [requestReport, setRequestReport] = useState(false)
  const [handoffProvider, setHandoffProvider] = useState("")
  const [handoffModel, setHandoffModel] = useState("")

  useEffect(() =>
  {
    const api = acquireVsCodeApiOnce()

    const onMessage = (event: MessageEvent) =>
    {
      const data = event.data as { type?: string; data?: unknown } | undefined
      if (data?.type === "moriarty-native-session-state" && isNativeSessionContextView(data.data))
        setView(data.data)
    }

    window.addEventListener("message", onMessage)
    api?.postMessage({ type: "moriarty-native-session-watch", instanceId })

    return () =>
    {
      window.removeEventListener("message", onMessage)
      api?.postMessage({ type: "moriarty-native-session-unwatch", instanceId })
    }
  }, [instanceId])

  const api = acquireVsCodeApiOnce()

  const numberOr = (text: string): number | undefined =>
  {
    const trimmed = text.trim()
    if (trimmed.length === 0) return undefined

    const value = Number(trimmed)
    return Number.isFinite(value) ? value : undefined
  }

  const post = (action: string, options: Record<string, unknown> = {}) =>
  {
    api?.postMessage({ type: "moriarty-native-session-action", action, options })
  }

  const active = view?.active ?? null
  const candidate = view?.candidate ?? null

  return (
    <div
      className="moriarty-native-engine moriarty-native-session"
      data-instance-id={instanceId}
      data-connection={view?.connected === true ? "connected" : "disconnected"}
    >
      <div className="moriarty-native-engine-header">
        <span className="moriarty-native-engine-title">Native Session & Context</span>
      </div>

      {!view && (
        <div className="moriarty-native-engine-note">Awaiting the session view.</div>
      )}

      <div className="moriarty-native-engine-controls">
        <input
          className="moriarty-native-engine-input"
          placeholder="session id"
          value={sessionId}
          onChange={(event) => setSessionId(event.target.value)}
        />
                <button onClick={() => post("select", { sessionId })} data-role="session-select">Select</button>
                <button onClick={() => post("refresh")} data-role="session-refresh">Refresh</button>
      </div>

      {view && view.sessionId.length > 0 && (
                <div className="moriarty-native-engine-note" data-role="session-identity">
          session <strong>{view.sessionId}</strong>
          {view.sessionFound
            ? ` — ${view.sessionTitle.length > 0 ? view.sessionTitle : "untitled"} — records ${view.recordCount}, executions ${view.executionCount}, TODOs ${view.todoCount}`
            : " — not found"}
        </div>
      )}

      {view && view.lastError.length > 0 && (
                <div className="moriarty-native-engine-error" data-role="session-error">{view.lastError}</div>
      )}

      {view && view.lastConstructionFailure.length > 0 && (
                <div className="moriarty-native-engine-error" data-role="construction-failure">construction: {view.lastConstructionFailure}</div>
      )}

      {view && (active !== null || candidate !== null) && (
                <div className="moriarty-native-engine-note" data-role="context-summary">
          {active !== null && (
            <div>
              active rev {active.revision} — {active.consumedEstimatedTokens} tokens
              {active.tokenEstimated ? " (estimated)" : ""} — headroom {active.remainingHeadroom} —
              items {active.itemCount}, excluded {active.excludedCount}
              {active.excludedCategories.length > 0 ? ` — ${active.excludedCategories.join(", ")}` : ""}
            </div>
          )}
          {candidate !== null && (
            <div>
              candidate rev {candidate.revision} — {candidate.consumedEstimatedTokens} tokens
              {candidate.tokenEstimated ? " (estimated)" : ""} — headroom {candidate.remainingHeadroom} —
              items {candidate.itemCount}, excluded {candidate.excludedCount}
              {view.candidateStale ? " — stale: committed information not incorporated" : ""}
            </div>
          )}
          <div>promotions {view.promotionCount}, rebuilds {view.rebuildCount}</div>
        </div>
      )}

      <div className="moriarty-native-engine-controls">
        <input
          className="moriarty-native-engine-input"
          placeholder="budget tokens"
          value={budgetTokens}
          onChange={(event) => setBudgetTokens(event.target.value)}
        />
        <input
          className="moriarty-native-engine-input"
          placeholder="capacity tokens"
          value={capacityTokens}
          onChange={(event) => setCapacityTokens(event.target.value)}
        />
        <input
          className="moriarty-native-engine-input"
          placeholder="reserve tokens"
          value={reserveTokens}
          onChange={(event) => setReserveTokens(event.target.value)}
        />
        <label>
          <input type="checkbox" checked={promote} onChange={(event) => setPromote(event.target.checked)} />
          promote
        </label>
                <button data-role="session-rebuild" onClick={() => post("rebuild", {
          budgetTokens: numberOr(budgetTokens),
          capacityTokens: numberOr(capacityTokens),
          reserveTokens: numberOr(reserveTokens),
          promote
                })}>Rebuild</button>
                <button onClick={() => post("promote")} data-role="session-promote">Promote candidate</button>
                <button onClick={() => post("optimize")} data-role="session-optimize">Evaluate optimization</button>
      </div>

      {view?.lastDecision !== null && view?.lastDecision !== undefined && (
                <div className="moriarty-native-engine-note" data-role="optimization-decision">
          <div>
            optimization: {view.lastDecision.promote ? "promote" : "retain active"} — {view.lastDecision.reasoning}
          </div>
          {view.lastDecision.factors.map((factor, index) => (
            <div key={index}>
              {factor.name}: {factor.value}{factor.measured ? " (measured)" : " (estimate/unavailable)"}
            </div>
          ))}
        </div>
      )}

      {view && view.handoffs.length > 0 && (
                <div className="moriarty-native-engine-note" data-role="handoff-history">
          <div>handoff history:</div>
          {view.handoffs.map((handoff) => (
            <div key={handoff.id}>
              {handoff.id} — {handoff.status}
              {handoff.provider.length > 0 ? ` — provider ${handoff.provider}` : ""}
              {handoff.model.length > 0 ? ` — model ${handoff.model}` : ""}
              {handoff.reportChars > 0 ? ` — ${handoff.reportChars} chars` : ""}
            </div>
          ))}
        </div>
      )}

      <div className="moriarty-native-engine-controls">
        <input
          className="moriarty-native-engine-input"
          placeholder="handoff id"
          value={handoffId}
          onChange={(event) => setHandoffId(event.target.value)}
        />
        <input
          className="moriarty-native-engine-input"
          placeholder="provider at boundary"
          value={handoffProvider}
          onChange={(event) => setHandoffProvider(event.target.value)}
        />
        <input
          className="moriarty-native-engine-input"
          placeholder="model at boundary"
          value={handoffModel}
          onChange={(event) => setHandoffModel(event.target.value)}
        />
        <label>
          <input type="checkbox" checked={requestReport} onChange={(event) => setRequestReport(event.target.checked)} />
          request report through inference
        </label>
      </div>

      <textarea
        className="moriarty-native-engine-textarea"
        placeholder="continuity report (leave empty to request one through inference)"
        value={handoffReport}
        onChange={(event) => setHandoffReport(event.target.value)}
      />

      <div className="moriarty-native-engine-controls">
                <button data-role="handoff-prepare" onClick={() => post("prepare-handoff", {
          report: handoffReport,
          requestReport,
          provider: handoffProvider,
          model: handoffModel
        })}>Prepare handoff</button>
                <button data-role="handoff-activate" onClick={() => post("activate-handoff", {
          handoffId,
          budgetTokens: numberOr(budgetTokens),
          capacityTokens: numberOr(capacityTokens),
          reserveTokens: numberOr(reserveTokens)
                })}>Activate handoff</button>
      </div>

      {view && view.now.length > 0 && (
                <div className="moriarty-native-engine-note" data-role="now-information">
          <div>NOW (being assembled):</div>
          {view.now.map((request) => (
            <div key={request.requestId}>
              {request.requestId} — thinking {request.thinkingChars}, response {request.contentChars}
              {request.prefillReported ? ` — prefill ${request.prefillProcessed} (cache ${request.prefillCache})` : " — prefill not reported"}
              {request.terminal ? ` — ${request.outcome}` : " — running"}
              {request.toolCalls.length > 0
                ? ` — tools: ${request.toolCalls.map((call) => `${call.functionName}${call.complete ? "" : " (incomplete)"}`).join(", ")}`
                : ""}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}