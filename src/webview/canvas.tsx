import { useEffect, useState } from "react"

import "./styles/theme.css"

interface CanvasLayout {
  instanceId: string
  canvas: string
  visible: boolean
}

interface CanvasVsCodeApi {
  postMessage: (message: unknown) => void
}

export const MoriartyCanvas = () => {
  const [layouts, setLayouts] = useState<CanvasLayout[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | undefined>()
  const [vscode, setVscode] = useState<CanvasVsCodeApi | undefined>()

  useEffect(() => {
    const api = (window as unknown as { acquireVsCodeApi?: () => CanvasVsCodeApi }).acquireVsCodeApi?.()
    setVscode(api)
    api?.postMessage({ type: "moriarty-canvas-ready" })
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "moriarty-canvas-state") {
        setActiveConversationId(event.data.data?.activeConversationId)
        setLayouts(Array.isArray(event.data.data?.layouts) ? event.data.data.layouts : [])
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [])

  return (
    <main className="moriarty-canvas">
      <header className="moriarty-canvas-header">
        <span>Moriarty Canvas</span>
        <button type="button" onClick={() => vscode?.postMessage({ type: "moriarty-canvas-add" })}>Add widget</button>
      </header>
      <section className="moriarty-canvas-grid" title={activeConversationId ? `Session ${activeConversationId}` : "Shared session"}>
        {layouts.length === 0 ? (
          <div className="moriarty-canvas-empty">Blank canvas</div>
        ) : layouts.filter((layout) => layout.visible).map((layout) => (
          <article key={layout.instanceId} className="moriarty-canvas-widget">
            <strong>{layout.instanceId}</strong>
            <div>{layout.canvas}</div>
            <button type="button" onClick={() => vscode?.postMessage({ type: "moriarty-canvas-remove", instanceId: layout.instanceId })}>Remove</button>
          </article>
        ))}
      </section>
    </main>
  )
}
