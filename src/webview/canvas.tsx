import { useEffect, useState } from "react"

import "./styles/theme.css"

import { CanvasWidgetMenu, type CanvasWidgetType } from "./canvas-menu"
import { widgetRendererFor } from "./widget-renderers"
import { acquireVsCodeApiOnce } from "./vscode-api"
import { CanvasWidgetBoundary } from "./canvas-widget-boundary"

export { CanvasWidgetBoundary } from "./canvas-widget-boundary"
interface CanvasLayout {
  instanceId: string
  canvas: string
  visible: boolean
  typeId?: string
}

interface CanvasVsCodeApi {
  postMessage: (message: unknown) => void
}


export const MoriartyCanvas = () => {
  const [layouts, setLayouts] = useState<CanvasLayout[]>([])
  const [types, setTypes] = useState<CanvasWidgetType[]>([])
  const [vscode, setVscode] = useState<CanvasVsCodeApi | undefined>()
  useEffect(() => {
    const api = acquireVsCodeApiOnce()
    setVscode(api)
    api?.postMessage({ type: "moriarty-canvas-ready" })
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "moriarty-canvas-state") {
        const data = event.data.data
        if (Array.isArray(data?.types)) setTypes(data.types)
        setLayouts(Array.isArray(data?.layouts) ? data.layouts : [])
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [])

  // The native VS Code container already identifies the canvas, so the webview
  // chrome keeps only widget management controls.
  const visibleLayouts = layouts.filter((layout) => layout.visible)

  return (
    <main className="moriarty-canvas">
      <header className="moriarty-canvas-controls">
        <CanvasWidgetMenu
          types={types}
          onAddWidget={(typeId) => vscode?.postMessage({ type: "moriarty-canvas-add", typeId })}
        />
      </header>
      <section className="moriarty-canvas-grid">
        {visibleLayouts.length === 0 ? (
          <div className="moriarty-canvas-empty">Blank canvas</div>
        ) : (
          visibleLayouts.map((layout) => {
            const typeId = layout.typeId ?? "widget-one"
            const renderer = widgetRendererFor(typeId)
            return (
              <article key={layout.instanceId} className="moriarty-canvas-widget">
                <CanvasWidgetBoundary instanceId={layout.instanceId}>
                  {renderer ? (
                    renderer({ instanceId: layout.instanceId, typeId })
                  ) : (
                    <div className="moriarty-canvas-widget-placeholder">
                      <strong>{layout.instanceId}</strong>
                      <div>{typeId}</div>
                    </div>
                  )}
                </CanvasWidgetBoundary>
                <button
                  type="button"
                  className="moriarty-canvas-widget-remove"
                  onClick={() => vscode?.postMessage({ type: "moriarty-canvas-remove", instanceId: layout.instanceId })}
                >
                  Remove
                </button>
              </article>
            )
          })
        )}
      </section>
    </main>
  )
}
