import { useEffect, useRef, useState } from "react"
import { emptyNativeAgentChatView, type NativeAgentChatView } from "../../common/native-agent-chat"
import { acquireVsCodeApiOnce } from "../vscode-api"

export const NativeAgentChatWidget = ({ instanceId }: { instanceId: string }) => {
  const [view, setView] = useState<NativeAgentChatView>(emptyNativeAgentChatView())
  const [title, setTitle] = useState("")
  const [sessionId, setSessionId] = useState("")
  const [provider, setProvider] = useState("")
  const [model, setModel] = useState("")
  const [message, setMessage] = useState("")


  const historyRef = useRef<HTMLDivElement>(null)
  const scrollLockedRef = useRef(false)

  useEffect(() => {
    if (view.provider) setProvider(view.provider)
    if (view.model) setModel(view.model)
  }, [view.provider, view.model])

  useEffect(() => {
    if (!scrollLockedRef.current)
      historyRef.current?.scrollTo({ top: historyRef.current.scrollHeight, behavior: "auto" })
  }, [view.history])
  useEffect(() => {
    const api = acquireVsCodeApiOnce()
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; data?: unknown } | undefined
      if (data?.type === "moriarty-native-agent-chat-state") setView(data.data as NativeAgentChatView)
    }
    window.addEventListener("message", onMessage)
    api?.postMessage({ type: "moriarty-native-agent-chat-watch", instanceId })
    return () => {
      window.removeEventListener("message", onMessage)
      api?.postMessage({ type: "moriarty-native-agent-chat-unwatch", instanceId })
    }
  }, [instanceId])
  useEffect(() => {
    const api = acquireVsCodeApiOnce()
    const interval = window.setInterval(() =>
      api?.postMessage({ type: "moriarty-native-agent-chat-action", action: "refresh", options: {} }), 500)
    return () => window.clearInterval(interval)
  }, [instanceId])

  const api = acquireVsCodeApiOnce()
  const post = (action: string, options: Record<string, unknown> = {}) =>
    api?.postMessage({ type: "moriarty-native-agent-chat-action", action, options })

  return (
    <div className="moriarty-native-engine moriarty-native-agent-chat" data-instance-id={instanceId}>
      <div className="moriarty-native-engine-header">
        <span className="moriarty-native-engine-title">Native Agent Chat</span>
        <span className="moriarty-native-engine-status">{view.connected ? "connected" : "disconnected"}{view.state ? ` / ${view.state}` : ""}</span>
      </div>

      <div className="moriarty-native-engine-controls">
        <input className="moriarty-native-engine-input" placeholder="session title" value={title} onChange={(event) => setTitle(event.target.value)} />
        <button onClick={() => post("create", { title })}>Create session</button>
      </div>

      {view.sessions.length > 0 && (
        <select value={view.sessionId} onChange={(event) => post("select", { sessionId: event.target.value })}>
          <option value="">Select a session</option>
          {view.sessions.map((session) => <option key={session.id} value={session.id}>{session.title || session.id}</option>)}
        </select>
      )}

      <div className="moriarty-native-engine-controls">
        <select
          value={provider}
          onChange={(event) =>
          {
            const selected = view.providers.find((entry) => entry.id === event.target.value)
            setProvider(event.target.value)
            setModel(selected?.model ?? "")
            post("provider", { provider: event.target.value, model: selected?.model ?? "" })
          }}
        >
          <option value="">Select provider</option>
          {view.providers.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
        </select>
        <select
          value={model}
          onChange={(event) =>
          {
            setModel(event.target.value)
            post("provider", { provider, model: event.target.value })
          }}
        >
          <option value="">Select model</option>
          {(provider ? (view.models.length > 0 ? view.models : [view.providers.find((entry) => entry.id === provider)?.model ?? ""]) : [])
            .filter((entry) => entry.length > 0)
            .map((entry) => <option key={entry} value={entry}>{entry}</option>)
          }
        </select>
      </div>

      {view.lastError && <div className="moriarty-native-engine-error">{view.lastError}</div>}
      {view.interventionReason && <div className="moriarty-native-engine-error">Intervention: {view.interventionReason}</div>}

      <div className="moriarty-native-engine-controls">
        <button onClick={() => post("pause")}>Pause</button>
        <button onClick={() => post("resume")}>Resume</button>
        <button onClick={() => post("cancel")}>Cancel</button>
        <button onClick={() => post("stop")}>Stop</button>
        <button onClick={() => post("refresh")}>Refresh</button>
      </div>


      <div className="moriarty-native-engine-controls">
        <span>pending: {view.pendingResultIds.length} (withheld: {view.pendingResultCount})</span>
        {view.pendingResultIds.length > 0 && (
          <button onClick={() => post("pending-delete-all")}>Delete all pending</button>
        )}
        {view.pendingResultIds.map((invocationId) => (
          <span key={invocationId}>
            <code>{invocationId}</code>
            <button onClick={() => post("pending-send", { invocationId })}>Send</button>
            <button onClick={() => post("pending-withhold", { invocationId })}>Withhold</button>
            <button onClick={() => post("pending-delete", { invocationId })}>Delete</button>
          </span>
        ))}
      </div>

      <div ref={historyRef} className="moriarty-native-engine-history" style={{ minHeight: 160, maxHeight: 320, overflow: "auto" }} onScroll={(event) => { const element = event.currentTarget; scrollLockedRef.current = element.scrollHeight - element.scrollTop - element.clientHeight > 24 }}>
        {view.history.map((entry) => (
          <div key={entry.id} data-kind={entry.kind}><strong>{entry.kind}</strong>{entry.role ? ` / ${entry.role}` : ""}: {entry.content}</div>
        ))}
      </div>

      <div className="moriarty-native-engine-controls">
        <textarea className="moriarty-native-engine-input" placeholder="Instruction" value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (message.trim()) { post("submit", { content: message }); setMessage("") } } }} />
        <button onClick={() => { post("submit", { content: message }); setMessage("") }}>Submit</button>
      </div>
    </div>
  )
}
