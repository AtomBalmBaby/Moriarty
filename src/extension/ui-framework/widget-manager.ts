import type { UiFrameworkWidgetRegistry } from "./widget-registry"
import type { UiFrameworkWidgetRuntime, UiFrameworkWidgetInstanceState } from "./widget-runtime"

export type UiFrameworkCanvas =
  | "primary-sidebar"
  | "secondary-sidebar"
  | "lower-panel"
  | "editor-area"
  | "floating"

export interface UiFrameworkCanvasCapabilities {
  primarySidebar: boolean
  secondarySidebar: boolean
  lowerPanel: boolean
  editorArea: boolean
  floating: boolean
}

export interface UiFrameworkWidgetLayout {
  instanceId: string
  canvas: UiFrameworkCanvas
  visible: boolean
  presentation: Record<string, unknown>
}

export interface UiFrameworkWidgetLayoutStore {
  read(): unknown
  write(layout: UiFrameworkWidgetLayout[]): void
}

export interface UiFrameworkMoveContext {
  instanceId: string
  from: UiFrameworkCanvas
  to: UiFrameworkCanvas
}

export interface UiFrameworkWidgetManagerHost {
  move?(context: UiFrameworkMoveContext): boolean | void
}

const CANVAS_FALLBACK: UiFrameworkCanvas = "lower-panel"

export class UiFrameworkWidgetManager {
  private readonly layouts = new Map<string, UiFrameworkWidgetLayout>()
  private readonly observers = new Set<() => void>()

  public constructor(
    private readonly runtime: UiFrameworkWidgetRuntime,
    private readonly registry: UiFrameworkWidgetRegistry,
    private readonly host: UiFrameworkWidgetManagerHost = {},
    private readonly store?: UiFrameworkWidgetLayoutStore
  ) {
    for (const registration of this.registry.instancesSnapshot()) {
      if (!this.layouts.has(registration.id)) {
        this.layouts.set(registration.id, { instanceId: registration.id, canvas: CANVAS_FALLBACK, visible: true, presentation: {} })
      }
    }
    this.restoreLayout()
  }

  public capabilities(): UiFrameworkCanvasCapabilities {
    return {
      primarySidebar: true,
      secondarySidebar: true,
      lowerPanel: true,
      editorArea: true,
      floating: false
    }
  }

  public discovery(): { types: { id: string; title: string; category: string }[]; instances: string[] } {
    return {
      types: this.registry.typesSnapshot().map((entry) => ({ id: entry.id, title: entry.title, category: entry.category })),
      instances: this.registry.instancesSnapshot().map((entry) => entry.id)
    }
  }

  /** The registered widget type of one instance, or undefined when the instance is unknown. */
  public typeId(instanceId: string): string | undefined {
    return this.registry.instance(instanceId)?.typeId
  }

  public create(instanceId: string, typeId = "widget-one", canvas: UiFrameworkCanvas = CANVAS_FALLBACK): UiFrameworkWidgetInstanceState {
    this.requireCanvas(canvas)
    this.registry.registerInstance({ id: instanceId, typeId, parameters: {} })
    const state = this.runtime.mount(instanceId)
    this.layouts.set(instanceId, { instanceId, canvas, visible: true, presentation: {} })
    this.persist()
    return state
  }

  public remove(instanceId: string): boolean {
    if (!this.layouts.has(instanceId) && !this.registry.instance(instanceId)) return false
    this.runtime.dispose(instanceId)
    this.registry.unregisterInstance(instanceId)
    this.layouts.delete(instanceId)
    this.persist()
    return true
  }

  public move(instanceId: string, to: UiFrameworkCanvas): UiFrameworkWidgetLayout {
    this.requireCanvas(to)
    const original = this.layout(instanceId)
    if (original.canvas === to) return this.copyLayout(original)

    const accepted = this.host.move?.({ instanceId, from: original.canvas, to })
    if (accepted === false) return this.copyLayout(original)

    const next = { ...original, canvas: to }
    this.layouts.set(instanceId, next)
    this.persist()
    return this.copyLayout(next)
  }

  public clone(instanceId: string, cloneId: string): UiFrameworkWidgetLayout {
    const original = this.layout(instanceId)
    if (this.layouts.has(cloneId) || this.registry.instance(cloneId)) {
      throw new Error(`Widget instance "${cloneId}" already exists.`)
    }
    this.runtime.clone(instanceId, cloneId)
    this.layouts.set(cloneId, {
      instanceId: cloneId,
      canvas: original.canvas,
      visible: original.visible,
      presentation: { ...original.presentation }
    })
    this.persist()
    return this.layout(cloneId)
  }

  public reset(instanceId: string): UiFrameworkWidgetLayout {
    const original = this.layout(instanceId)
    const next = { ...original, canvas: CANVAS_FALLBACK, visible: true, presentation: {} }
    this.layouts.set(instanceId, next)
    this.persist()
    return this.copyLayout(next)
  }

  public hide(instanceId: string): UiFrameworkWidgetLayout {
    const original = this.layout(instanceId)
    const next = { ...original, visible: false }
    this.layouts.set(instanceId, next)
    this.persist()
    return this.copyLayout(next)
  }

  public reopen(instanceId: string): UiFrameworkWidgetLayout {
    const original = this.layout(instanceId)
    const next = { ...original, visible: true }
    this.layouts.set(instanceId, next)
    this.persist()
    return this.copyLayout(next)
  }

  public setPresentation(instanceId: string, presentation: Record<string, unknown>): UiFrameworkWidgetLayout {
    const original = this.layout(instanceId)
    const next = { ...original, presentation: { ...presentation } }
    this.layouts.set(instanceId, next)
    this.persist()
    return this.copyLayout(next)
  }

  public layout(instanceId: string): UiFrameworkWidgetLayout {
    const layout = this.layouts.get(instanceId)
    if (!layout) throw new Error(`Unknown widget layout "${instanceId}".`)
    return this.copyLayout(layout)
  }

  public layoutsSnapshot(): UiFrameworkWidgetLayout[] {
    return [...this.layouts.values()].map((entry) => this.copyLayout(entry))
  }

  public restoreLayout(): UiFrameworkWidgetLayout[] {
    if (!this.store) return this.layoutsSnapshot()
    const raw = this.store.read()
    if (!Array.isArray(raw)) return this.layoutsSnapshot()
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue
      const candidate = entry as Partial<UiFrameworkWidgetLayout>
      if (!candidate.instanceId || !this.registry.instance(candidate.instanceId)) continue
      if (!this.validCanvas(candidate.canvas)) continue
      this.layouts.set(candidate.instanceId, {
        instanceId: candidate.instanceId,
        canvas: candidate.canvas,
        visible: candidate.visible !== false,
        presentation: candidate.presentation && typeof candidate.presentation === "object"
          ? { ...candidate.presentation }
          : {}
      })
    }
    return this.layoutsSnapshot()
  }

  private requireCanvas(canvas: UiFrameworkCanvas): void {
    if (!this.validCanvas(canvas)) {
      throw new Error(`Canvas "${canvas}" is unavailable or unsupported.`)
    }
  }

  private validCanvas(canvas: UiFrameworkCanvas | undefined): canvas is UiFrameworkCanvas {
    if (!canvas) return false
    if (canvas === "floating") return false
    return canvas === "primary-sidebar" || canvas === "secondary-sidebar" || canvas === "lower-panel" || canvas === "editor-area"
  }

  private persist(): void 
  {
    this.store?.write(this.layoutsSnapshot())
    // A canvas reading these layouts must re-read them, not keep a stale copy.
    for (const observer of [...this.observers]) observer()
  }

  /** Notified whenever a layout changes, so an open canvas re-reads its widgets. */
  public onDidChange(listener: () => void): () => void 
  {
    this.observers.add(listener)
    return () => 
    {
      this.observers.delete(listener)
    }
  }

  private copyLayout(layout: UiFrameworkWidgetLayout): UiFrameworkWidgetLayout {
    return {
      instanceId: layout.instanceId,
      canvas: layout.canvas,
      visible: layout.visible,
      presentation: { ...layout.presentation }
    }
  }
}
