import { useEffect, useRef, useState } from "react"

import {
  type NativeSessionContextView,
  isNativeSessionContextView
} from "../../common/native-session-context"
import { acquireVsCodeApiOnce } from "../vscode-api"

export interface NativeSessionContextWidgetProps {
  instanceId: string
}


const formatTokens = (value: number): string => value.toLocaleString("en-US")

interface ContextCapacity {
  consumed: number
  total: number
  estimated: boolean
  itemCount: number
}

const contextCapacity = (summary: NativeSessionContextView["active"] & object): ContextCapacity =>
{
  const consumed = Math.max(0, summary.consumedEstimatedTokens)
  const remaining = Math.max(0, summary.remainingHeadroom)
  return { consumed, total: consumed + remaining, estimated: summary.tokenEstimated, itemCount: summary.itemCount }
}

const DonutChart = ({ title, summary, candidate, stale, promotionStatus, progress, onCandidatePress, onCandidateRelease, onCandidateKeyDown, onCandidateKeyUp }: {
  title: string
  summary: NativeSessionContextView["active"]
  candidate?: boolean
  stale?: boolean
  promotionStatus?: "idle" | "holding" | "pending" | "rejected" | "confirmed"
  progress?: number
  onCandidatePress?: () => void
  onCandidateRelease?: () => void
  onCandidateKeyDown?: (event: { key: string; preventDefault: () => void }) => void
  onCandidateKeyUp?: (event: { key: string; preventDefault: () => void }) => void
}) =>
{
  const data = summary ? contextCapacity(summary) : null
  const available = !!data && data.total > 0
  const occupiedPercent = available ? (data.consumed / data.total) * 100 : 0
  const unusedPercent = available ? 100 - occupiedPercent : 0
  const circumference = 2 * Math.PI * 68
  const occupiedLength = circumference * occupiedPercent / 100
  const candidateUnavailable = candidate && (!available || stale)
  const centerLabel = candidateUnavailable ? (stale ? "Stale" : "Unavailable")
    : promotionStatus === "pending" ? "Pending"
      : promotionStatus === "rejected" ? "Rejected"
        : promotionStatus === "confirmed" ? "Promoted"
          : candidate ? "Promote" : ""
  return (
    <div className="moriarty-context-chart" data-chart={candidate ? "candidate" : "active"}>
      <div className="moriarty-context-chart-title">{title}</div>
      <svg viewBox="0 0 220 220" role="img" aria-label={`${title} context chart`}>
        <circle cx="110" cy="110" r="68" fill="none" stroke="#303030" strokeWidth="56" />
        {available && (
          <>
            <circle cx="110" cy="110" r="68" fill="none" stroke="#5b8ff9" strokeWidth="56"
              strokeDasharray={`${occupiedLength} ${circumference - occupiedLength}`}
              strokeDashoffset="0" transform="rotate(-90 110 110)">
              <title>{`Occupied context: ${formatTokens(data.consumed)} tokens, ${occupiedPercent.toFixed(1)}%${data.estimated ? " (estimated)" : " (measured)"}; records ${data.itemCount}`}</title>
            </circle>
            {unusedPercent > 0 && (
              <circle cx="110" cy="110" r="68" fill="none" stroke="#303030" strokeWidth="56"
                strokeDasharray={`${circumference * unusedPercent / 100} ${circumference * occupiedPercent / 100}`}
                strokeDashoffset={-occupiedLength} transform="rotate(-90 110 110)">
                <title>{`Unused capacity: ${formatTokens(data.total - data.consumed)} tokens, ${unusedPercent.toFixed(1)}%`}</title>
              </circle>
            )}
          </>
        )}
        {candidate && !candidateUnavailable && (
          <>
            <circle cx="110" cy="110" r="49" fill="none" stroke="var(--vscode-panel-border)" strokeWidth="3" />
            <circle cx="110" cy="110" r="49" fill="none" stroke="#ffb86c" strokeWidth="4"
              strokeDasharray={`${2 * Math.PI * 49 * (progress ?? 0)} ${2 * Math.PI * 49}`}
              transform="rotate(-90 110 110)" className="moriarty-context-progress" />
          </>
        )}
        {available ? (
          <g data-role={candidate ? "candidate-centre" : undefined} className={candidate ? "moriarty-context-candidate-centre" : "moriarty-context-centre"}
            role={candidate ? "button" : undefined} tabIndex={candidate && !candidateUnavailable ? 0 : undefined}
            aria-label={candidate ? `Hold to promote candidate context, ${promotionStatus ?? "idle"}` : undefined}
            aria-disabled={candidateUnavailable || undefined}
            onPointerDown={candidate && !candidateUnavailable ? onCandidatePress : undefined}
            onPointerUp={candidate ? onCandidateRelease : undefined}
            onPointerLeave={candidate ? onCandidateRelease : undefined}
            onKeyDown={candidate && !candidateUnavailable ? onCandidateKeyDown : undefined}
            onKeyUp={candidate ? onCandidateKeyUp : undefined}>
            <text x="110" y="91" textAnchor="middle" className="moriarty-context-value">{formatTokens(data.consumed)}</text>
            <text x="110" y="108" textAnchor="middle" className="moriarty-context-total">/ {formatTokens(data.total)}</text>
            <text x="110" y="125" textAnchor="middle" className="moriarty-context-percent">{occupiedPercent.toFixed(1)}%</text>
            {candidate && <text x="110" y="147" textAnchor="middle" className="moriarty-context-promote">{centerLabel}</text>}
          </g>
        ) : (
          <g className="moriarty-context-centre">
            <text x="110" y="112" textAnchor="middle" className="moriarty-context-value">No data</text>
            {candidate && <text x="110" y="132" textAnchor="middle" className="moriarty-context-promote">Unavailable</text>}
          </g>
        )}
      </svg>
    </div>
  )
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
  const [promotionStatus, setPromotionStatus] = useState<"idle" | "holding" | "pending" | "rejected" | "confirmed">("idle")
  const [promotionProgress, setPromotionProgress] = useState(0)
  const promotionTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const promotionBaseline = useRef(0)
  const promotionRequested = useRef(false)
  useEffect(() => () =>
  {
    if (promotionTimer.current !== undefined) clearInterval(promotionTimer.current)
  }, [])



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

  useEffect(() =>
  {
    if (!view) return
    if (promotionStatus === "pending")
    {
      if (view.lastError.length > 0) setPromotionStatus("rejected")
      else if (view.promotionCount > promotionBaseline.current) setPromotionStatus("confirmed")
    }
  }, [view, promotionStatus])

  const cancelPromotionHold = () =>
  {
    if (promotionTimer.current !== undefined)
    {
      clearInterval(promotionTimer.current)
      promotionTimer.current = undefined
    }
    promotionRequested.current = false
    setPromotionProgress(0)
    setPromotionStatus((current) => current === "pending" ? current : "idle")
  }

  const beginPromotionHold = () =>
  {
    if (!candidate || view?.candidateStale || promotionRequested.current || promotionStatus === "pending") return
    if (promotionStatus === "rejected" || promotionStatus === "confirmed") setPromotionStatus("idle")
    promotionBaseline.current = view?.promotionCount ?? 0
    promotionRequested.current = true
    setPromotionStatus("holding")
    setPromotionProgress(0)
    const started = Date.now()
    promotionTimer.current = setInterval(() =>
    {
      const progress = Math.min(1, (Date.now() - started) / 2000)
      setPromotionProgress(progress)
      if (progress >= 1 && promotionTimer.current !== undefined)
      {
        clearInterval(promotionTimer.current)
        promotionTimer.current = undefined
        setPromotionStatus("pending")
        post("promote")
      }
    }, 16)
  }

  const keyDownPromotion = (event: { key: string; preventDefault: () => void }) =>
  {
    if (event.key !== " " && event.key !== "Enter") return
    event.preventDefault()
    beginPromotionHold()
  }

  const keyUpPromotion = (event: { key: string; preventDefault: () => void }) =>
  {
    if (event.key !== " " && event.key !== "Enter") return
    event.preventDefault()
    cancelPromotionHold()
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
        <div className="moriarty-context-section" data-role="context-summary">
          <div className="moriarty-context-charts">
            <DonutChart title="Active context" summary={active} />
            <DonutChart
              title="Candidate context"
              summary={candidate}
              candidate
              stale={view.candidateStale}
              promotionStatus={promotionStatus}
              progress={promotionProgress}
              onCandidatePress={beginPromotionHold}
              onCandidateRelease={cancelPromotionHold}
              onCandidateKeyDown={keyDownPromotion}
              onCandidateKeyUp={keyUpPromotion}
            />
          </div>
          {active !== null && candidate !== null && (
            <div className="moriarty-context-reduction" data-role="context-reduction">
              {`Potential reduction: ${formatTokens(Math.max(0, active.consumedEstimatedTokens - candidate.consumedEstimatedTokens))} tokens`}
              {active.consumedEstimatedTokens > 0
                ? ` / ${(((active.consumedEstimatedTokens - candidate.consumedEstimatedTokens) / active.consumedEstimatedTokens) * 100).toFixed(1)}%`
                : " / unavailable"}
            </div>
          )}
          <div className="moriarty-native-engine-note">
            {active?.tokenEstimated === true || candidate?.tokenEstimated === true
              ? "Estimated token counts are labelled as estimates. "
              : "Token counts are engine reported. "}
            Missing protocol fields: totalCapacityTokens, categoryBreakdown (category, tokens, percentage), categoryRecordCounts and reservedCapacityTokens/unusedCapacityTokens split; no values are inferred.
          </div>
          <div className="moriarty-native-engine-note">promotions {view.promotionCount}, rebuilds {view.rebuildCount}</div>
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