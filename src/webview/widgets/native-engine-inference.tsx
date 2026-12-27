import { useEffect, useState } from "react"

import {
  type NativeInferenceRequestView,
  type NativeInferenceView,
  isNativeInferenceView
} from "../../common/native-engine-inference"
import { formatNativeElapsed } from "./native-engine-diagnostics"
import { acquireVsCodeApiOnce } from "../vscode-api"

export interface NativeEngineInferenceWidgetProps {
  instanceId: string
}

/** Phase presentation for the operator interface. */
export const nativeInferencePhaseLabel = (phase: NativeInferenceRequestView["phase"]): string =>
{
  switch (phase)
  {
    case "submitted":
      return "Submitted"
    case "streaming":
      return "Streaming"
    case "settled":
      return "Completed"
    case "failed":
      return "Failed"
    case "cancelled":
      return "Cancelled"
    default:
      return phase
  }
}

/**
 * The statistics line of one request. Provider-reported counters are
 * presented as reported; elapsed time is a local observation; throughput is
 * labelled as a local estimate; unavailable fields are presented as
 * unavailable rather than as zero.
 */
export const inferenceStatistics = (view: NativeInferenceRequestView): string[] =>
{
  const statistics: string[] = []

  statistics.push(`provider ${view.provider.length > 0 ? view.provider : "unresolved"}`)
  statistics.push(`model ${view.model.length > 0 ? view.model : "unresolved"}`)

  if (view.prefill.reported)
    statistics.push(`prefill ${view.prefill.processed} / ${view.prefill.total} (cache ${view.prefill.cache})`)
  else
    statistics.push("prefill not reported")

  if (view.usage.reported)
    statistics.push(`tokens ${view.usage.completionTokens} / ${view.usage.totalTokens}`)
  else
    statistics.push("usage not reported")

  if (view.prefill.contextLimitTokens !== null)
    statistics.push(`context limit ${view.prefill.contextLimitTokens}`)
  else
    statistics.push("context limit unknown")

  if (view.estimatedTokensPerSecond !== null)
    statistics.push(`${view.estimatedTokensPerSecond.toFixed(1)} tok/s (local estimate)`)
  else
    statistics.push("throughput unavailable")

  return statistics
}

/**
 * The prefill percentage the provider's reported counters support:
 * (processed - cache) / (total - cache), per the established contract. When
 * the provider reported no progress or the bound is degenerate, this is
 * unavailable rather than zero.
 */
export const prefillPercentage = (view: NativeInferenceRequestView): number | null =>
{
  if (!view.prefill.reported) return null

  const denominator = view.prefill.total - view.prefill.cache
  if (denominator <= 0) return null

  const percentage = ((view.prefill.processed - view.prefill.cache) / denominator) * 100
  return Math.min(100, Math.max(0, percentage))
}

/**
 * The operator inference test widget: choose and configure the provider entry
 * and model, submit one test request, watch its incremental thinking, response
 * content, generated tool calls and provider-reported statistics, and cancel
 * it. Every displayed value originates from the native engine's streamed
 * information and correlated response over the existing protocol connection,
 * or from this widget's own local observation; nothing here is synthetic.
 *
 * Provider-reported statistics, local estimates and unavailable fields are
 * distinguished. Request identity and errors stay scoped to their own request;
 * recovered errors become history rather than current status. The widget
 * subscribes through the canvas message bridge and releases the subscription
 * when removed; removing it never terminates the engine.
 */
export const NativeEngineInferenceWidget = ({ instanceId }: NativeEngineInferenceWidgetProps) =>
{
  const [view, setView] = useState<NativeInferenceView | undefined>(undefined)

  const [provider, setProvider] = useState("")
  const [model, setModel] = useState("")
  const [prompt, setPrompt] = useState("")
  const [temperature, setTemperature] = useState("")
  const [maxTokens, setMaxTokens] = useState("")
  const [contextTokens, setContextTokens] = useState("")
  const [includeTools, setIncludeTools] = useState(true)

  useEffect(() =>
  {
    const api = acquireVsCodeApiOnce()

    const onMessage = (event: MessageEvent) =>
    {
      const data = event.data as { type?: string; data?: unknown } | undefined
      if (data?.type === "moriarty-native-engine-inference-state" && isNativeInferenceView(data.data))
        setView(data.data)
    }

    window.addEventListener("message", onMessage)
    api?.postMessage({ type: "moriarty-native-engine-inference-watch", instanceId })

    return () =>
    {
      window.removeEventListener("message", onMessage)
      api?.postMessage({ type: "moriarty-native-engine-inference-unwatch", instanceId })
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

  const submit = () =>
  {
    api?.postMessage({
      type: "moriarty-native-engine-inference-action",
      action: "submit",
      options: {
        prompt,
        provider: provider.trim(),
        model: model.trim(),
        includeTools,
        temperature: numberOr(temperature),
        maxTokens: numberOr(maxTokens),
        contextTokens: numberOr(contextTokens)
      }
    })
  }

  const active = view?.active ?? null
  const running = active !== null && (active.phase === "submitted" || active.phase === "streaming")
  const percentage = active !== null ? prefillPercentage(active) : null

  return (
    <div
      className="moriarty-native-engine moriarty-native-engine-inference"
      data-instance-id={instanceId}
      data-connection={view?.connected === true ? "connected" : "disconnected"}
    >
      <div className="moriarty-native-engine-header">
        <span className="moriarty-native-engine-title">Native Engine Inference</span>
      </div>

      {!view && (
        <div className="moriarty-native-engine-note">Awaiting the inference view.</div>
      )}

      {view && !view.connected && (
        <div className="moriarty-native-engine-note" data-role="connection-note">
          The engine connection is not established.
        </div>
      )}

      <div className="moriarty-native-engine-controls" data-role="inference-form">
        <select
          data-role="inference-provider"
          value={provider}
          onChange={(event) =>
          {
            const selected = view?.providers.find((entry) => entry.id === event.target.value)
            setProvider(event.target.value)
            setModel(selected?.model ?? "")
          }}
        >
          <option value="">Select provider</option>
          {(view?.providers ?? []).map((entry) =>
            <option key={entry.id} value={entry.id}>{entry.label}</option>)
          }
        </select>
        <select
          data-role="inference-model"
          value={model}
          onChange={(event) => setModel(event.target.value)}
        >
          <option value="">Select model</option>
          {(provider ? [view?.providers.find((entry) => entry.id === provider)?.model ?? ""] : [])
            .filter((entry) => entry.length > 0)
            .map((entry) => <option key={entry} value={entry}>{entry}</option>)
          }
        </select>
        <textarea
          data-role="inference-prompt"
          placeholder="prompt"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <input
          data-role="inference-temperature"
          type="text"
          placeholder="temperature"
          value={temperature}
          onChange={(event) => setTemperature(event.target.value)}
        />
        <input
          data-role="inference-max-tokens"
          type="text"
          placeholder="max tokens"
          value={maxTokens}
          onChange={(event) => setMaxTokens(event.target.value)}
        />
        <input
          data-role="inference-context-tokens"
          type="text"
          placeholder="context limit"
          value={contextTokens}
          onChange={(event) => setContextTokens(event.target.value)}
        />
        <label data-role="inference-include-tools">
          <input
            type="checkbox"
            checked={includeTools}
            onChange={(event) => setIncludeTools(event.target.checked)}
          />
          include registered tools
        </label>
        <button type="button" data-role="inference-submit" onClick={submit}>Submit test request</button>
        {running && active !== null && (
          <button
            type="button"
            data-role="inference-cancel"
            onClick={() => api?.postMessage({
              type: "moriarty-native-engine-inference-action",
              action: "cancel",
              requestId: active.requestId
            })}
          >
            Cancel
          </button>
        )}
      </div>

      {view && view.lastSubmissionError.length > 0 && (
        <div className="moriarty-native-engine-note moriarty-native-engine-error" data-role="submission-error">
          {view.lastSubmissionError}
        </div>
      )}

      {active !== null && (
        <div data-role="active-request">
          <div className="moriarty-native-engine-overview">
            <span data-role="request-identity">{active.requestId}</span>
            <span data-role="request-phase">{nativeInferencePhaseLabel(active.phase)}</span>
            <span data-role="request-elapsed">elapsed {formatNativeElapsed(active.elapsedMs)}</span>
          </div>

          {percentage !== null && (
            <div
              data-role="prefill-progress"
              role="progressbar"
              aria-label="provider-reported prefill progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(percentage)}
            >
              <div data-role="prefill-fill" style={{ width: `${percentage}%` }} />
            </div>
          )}

          <div data-role="inference-statistics">
            {inferenceStatistics(active).map((statistic) => (
              <span key={statistic} data-role="statistic">{statistic}</span>
            ))}
          </div>

          {active.thinking.length > 0 && (
            <div data-role="thinking-content">
              <div className="moriarty-native-engine-list-title">Thinking</div>
              <pre>{active.thinking}</pre>
            </div>
          )}

          {active.response.length > 0 && (
            <div data-role="response-content">
              <div className="moriarty-native-engine-list-title">Response</div>
              <pre>{active.response}</pre>
            </div>
          )}

          {active.toolCalls.length > 0 && (
            <div data-role="tool-calls">
              <div className="moriarty-native-engine-list-title">Generated tool calls</div>
              {active.toolCalls.map((call) => (
                <div key={call.index} data-role="tool-call" data-call-index={String(call.index)}>
                  <span data-role="tool-call-function">{call.functionName}</span>
                  <span data-role="tool-call-operation">
                    {call.operation.length > 0 ? call.operation : "unresolved operation"}
                  </span>
                  {call.complete
                    ? <span data-role="tool-call-status">{call.argumentsParsed ? "complete" : "complete, arguments not parsed"}</span>
                    : <span data-role="tool-call-status">incomplete — {call.problem.length > 0 ? call.problem : "not dispatchable"}</span>}
                </div>
              ))}
              <div className="moriarty-native-engine-note" data-role="tool-call-note">
                Generated tool calls are reported as canonical capability invocations; they are never executed here.
              </div>
            </div>
          )}

          {active.phase === "settled" && (
            <div data-role="terminal-status">
              Completed — finish reason {active.finishReason.length > 0 ? active.finishReason : "not reported"};
              malformed chunks {active.malformedChunkCount}
            </div>
          )}
          {active.phase === "failed" && (
            <div className="moriarty-native-engine-error" data-role="terminal-status">
              Failed — {active.errorMessage}
            </div>
          )}
          {active.phase === "cancelled" && (
            <div data-role="terminal-status">Cancelled — {active.errorMessage}</div>
          )}
        </div>
      )}

      {view && view.history.length > 0 && (
        <div data-role="history">
          <div className="moriarty-native-engine-list-title">Earlier requests</div>
          {view.history.map((entry) => (
            <div key={entry.requestId} data-role="history-entry" data-request-id={entry.requestId}>
              <span data-role="history-status">
                {entry.cancelled ? "cancelled" : entry.succeeded ? "completed" : "failed"}
              </span>
              <span>elapsed {formatNativeElapsed(entry.elapsedMs)}</span>
              {entry.errorMessage.length > 0 && <span>{entry.errorMessage}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}