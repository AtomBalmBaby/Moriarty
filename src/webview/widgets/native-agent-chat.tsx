import { useEffect, useState } from "react"
import { emptyNativeAgentChatView, type NativeAgentChatView } from "../../common/native-agent-chat"
import { acquireVsCodeApiOnce } from "../vscode-api"

export const NativeAgentChatWidget = ({ instanceId }: { instanceId: string }) => {
  const [view, setView] = useState<NativeAgentChatView>(emptyNativeAgentChatView())
  const [title, setTitle] = useState("")
  const [sessionId, setSessionId] = useState("")
  const [provider, setProvider] = useState("")
  const [model, setModel] = useState("")
  const [message, setMessage] = useState("")
  const [invocationId, setInvocationId] = useState("")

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

  const api = acquireVsCodeApiOnce()
  const post = (action: string, options: Record<string, unknown> = {}) =>
    api?.postMessage({ type: "moriarty-native-agent-chat-action", action, options })

  return (
    <div className="moriarty-native-engine moriarty-native-agent-chat" data-instance-id={instanceId}>
      <div className="moriarty-native-engine-header">
        <span className="moriarty-native-engine-title">Native Agent Chat</span>
        <span className="moriarty-native-engine-status">{view.connected ? "connected" : "disconnected"}</span>
      </div>

      <div className="moriarty-native-engine-controls">
        <input className="moriarty-native-engine-input" placeholder="session title" value={title} onChange={(event) => setTitle(event.target.value)} />
        <button onClick={() => post("create", { title })}>Create session</button>
        <input className="moriarty-native-engine-input" placeholder="session id" value={sessionId} onChange={(event) => setSessionId(event.target.value)} />
        <button onClick={() => post("select", { sessionId })}>Select session</button>
      </div>

      {view.sessions.length > 0 && (
        <select value={view.sessionId} onChange={(event) => post("select", { sessionId: event.target.value })}>
          <option value="">Select a session</option>
          {view.sessions.map((session) => <option key={session.id} value={session.id}>{session.title || session.id}</option>)}
        </select>
      )}

      <div className="moriarty-native-engine-controls">
        <input className="moriarty-native-engine-input" placeholder="provider id" value={provider} onChange={(event) => setProvider(event.target.value)} />
        {view.models.length > 0 && (
          <select value={model} onChange={(event) => setModel(event.target.value)}>
            <option value="">Select model</option>
            {view.models.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
          </select>
        )}
        <button onClick={() => post("provider", { provider, model })}>Discover models</button>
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
        <input className="moriarty-native-engine-input" placeholder="pending invocation id" value={invocationId} onChange={(event) => setInvocationId(event.target.value)} />
        <button onClick={() => post("pending-send", { invocationId })}>Send pending</button>
        <button onClick={() => post("pending-withhold", { invocationId })}>Withhold pending</button>
        <button onClick={() => post("pending-delete", { invocationId })}>Delete pending</button>
        <span>pending: {view.pendingResultCount}</span>
      </div>

      <div className="moriarty-native-engine-history" style={{ minHeight: 160, maxHeight: 320, overflow: "auto" }}>
        {view.history.map((entry) => (
          <div key={entry.id} data-kind={entry.kind}><strong>{entry.kind}</strong>{entry.role ? ` / ${entry.role}` : ""}: {entry.content}</div>
        ))}
      </div>

      <div className="moriarty-native-engine-controls">
        <textarea className="moriarty-native-engine-input" placeholder="Instruction" value={message} onChange={(event) => setMessage(event.target.value)} />
        <button onClick={() => { post("submit", { content: message }); setMessage("") }}>Submit</button>
      </div>
    </div>
  )
}
