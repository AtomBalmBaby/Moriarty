import type { UiFrameworkEnvelope } from "../../common/ui-framework/pipeline"
import type { SessionBlob, WidgetZeroSessionJournal } from "./session-journal"
import type { UiFrameworkWidgetRegistry } from "./widget-registry"

export type UiFrameworkWidgetLifecycle = "mounted" | "unmounted" | "reattached" | "disposed"
export type UiFrameworkWidgetBindingMode = "follow" | "inspect" | "pin"

export interface UiFrameworkWidgetPayloadStages {
  raw: unknown
  decoded: unknown
  normalized: unknown
  effective: unknown
  delivered: unknown
}

export interface UiFrameworkWidgetBinding {
  mode: UiFrameworkWidgetBindingMode
  objectId: string
  category?: string
  workSessionId?: string
}

export interface UiFrameworkWidgetInstanceState {
  id: string
  typeId: string
  lifecycle: UiFrameworkWidgetLifecycle
  binding: UiFrameworkWidgetBinding | null
  previewBinding: UiFrameworkWidgetBinding | null
  subscriptionCount: number
}

export interface UiFrameworkWidgetCapability {
  id: string
  protocolFamily: string
  visual: boolean
  headless: boolean
  cloneable: boolean
  capabilities: Record<string, unknown>
}

export interface UiFrameworkWidgetProjection {
  kind: "chronological" | "hierarchical"
  data: Array<UiFrameworkEnvelope | SessionBlob>
  objectCount: number
}

export interface UiFrameworkGenericInspectorResult {
  objectId: string
  category: string
  source: UiFrameworkEnvelope["source"] | "unknown"
  title: string
  description: string | null
  payload: UiFrameworkWidgetPayloadStages
  available: boolean
}

interface MountedWidget {
  id: string
  typeId: string
  lifecycle: UiFrameworkWidgetLifecycle
  binding: UiFrameworkWidgetBinding | null
  previewBinding: UiFrameworkWidgetBinding | null
  subscriptions: Set<() => void>
  capabilities: UiFrameworkWidgetCapability | null
}

export class UiFrameworkWidgetRuntime {
  private readonly widgets = new Map<string, MountedWidget>()
  private readonly providers = new Map<string, UiFrameworkWidgetCapability>()
  private readonly resolvers = new Map<string, string>()

  public constructor(
    private readonly journal: WidgetZeroSessionJournal,
    private readonly registry: UiFrameworkWidgetRegistry
  ) {}

  public mount(instanceId: string, typeId?: string): UiFrameworkWidgetInstanceState {
    const registered = this.registry.instance(instanceId)
    if (!registered) throw new Error(`Unknown widget instance "${instanceId}".`)
    if (this.widgets.has(instanceId)) throw new Error(`Widget instance "${instanceId}" is already mounted.`)
    const state: MountedWidget = {
      id: instanceId,
      typeId: typeId ?? registered.typeId,
      lifecycle: "mounted",
      binding: null,
      previewBinding: null,
      subscriptions: new Set(),
      capabilities: null
    }
    this.widgets.set(instanceId, state)
    return this.state(instanceId)
  }

  public unmount(instanceId: string): boolean {
    const widget = this.widgets.get(instanceId)
    if (!widget) return false
    this.unsubscribeAll(widget)
    widget.lifecycle = "unmounted"
    return true
  }

  public reattach(instanceId: string): UiFrameworkWidgetInstanceState {
    const widget = this.widgets.get(instanceId)
    if (!widget) throw new Error(`Widget instance "${instanceId}" is not mounted or registered.`)
    this.unsubscribeAll(widget)
    widget.lifecycle = "reattached"
    return this.state(instanceId)
  }

  public dispose(instanceId: string): boolean {
    const widget = this.widgets.get(instanceId)
    if (!widget) return false
    this.unsubscribeAll(widget)
    widget.lifecycle = "disposed"
    this.widgets.delete(instanceId)
    return this.registry.unregisterInstance(instanceId)
  }

  public clone(instanceId: string, cloneId: string): UiFrameworkWidgetInstanceState {
    const source = this.widgets.get(instanceId)
    const registration = this.registry.instance(instanceId)
    if (!source || !registration) throw new Error(`Unknown widget instance "${instanceId}".`)
    if (this.registry.instance(cloneId)) throw new Error(`Widget instance "${cloneId}" already exists.`)
    this.registry.registerInstance({
      id: cloneId,
      typeId: registration.typeId,
      workSessionId: registration.workSessionId,
      parameters: { ...registration.parameters }
    })
    const clone = this.mount(cloneId)
    if (source.binding) clone.binding = { ...source.binding }
    const mounted = this.widgets.get(cloneId)
    if (mounted && source.binding) mounted.binding = { ...source.binding }
    return this.state(cloneId)
  }

  public bind(instanceId: string, binding: UiFrameworkWidgetBinding): UiFrameworkWidgetInstanceState {
    const widget = this.requireMounted(instanceId)
    widget.binding = { ...binding }
    widget.previewBinding = null
    return this.state(instanceId)
  }

  public follow(instanceId: string, objectId: string): UiFrameworkWidgetInstanceState {
    return this.bind(instanceId, { mode: "follow", objectId })
  }

  public inspect(instanceId: string, objectId: string, category?: string): UiFrameworkWidgetInstanceState {
    return this.bind(instanceId, { mode: "inspect", objectId, category })
  }

  public pin(instanceId: string, objectId: string, category?: string): UiFrameworkWidgetInstanceState {
    return this.bind(instanceId, { mode: "pin", objectId, category })
  }

  public hotPreview(instanceId: string, binding: UiFrameworkWidgetBinding): UiFrameworkWidgetInstanceState {
    const widget = this.requireMounted(instanceId)
    widget.previewBinding = { ...binding }
    return this.state(instanceId)
  }

  public commitPreview(instanceId: string): UiFrameworkWidgetInstanceState {
    const widget = this.requireMounted(instanceId)
    if (widget.previewBinding) widget.binding = { ...widget.previewBinding }
    widget.previewBinding = null
    return this.state(instanceId)
  }

  public cancelPreview(instanceId: string): UiFrameworkWidgetInstanceState {
    const widget = this.requireMounted(instanceId)
    widget.previewBinding = null
    return this.state(instanceId)
  }

  public escape(instanceId: string): UiFrameworkWidgetInstanceState {
    return this.cancelPreview(instanceId)
  }

  public commitReturn(instanceId: string): UiFrameworkWidgetInstanceState {
    return this.commitPreview(instanceId)
  }

  public pressEscape(instanceId: string): UiFrameworkWidgetInstanceState {
    return this.escape(instanceId)
  }

  public pressEnter(instanceId: string): UiFrameworkWidgetInstanceState {
    return this.commitPreview(instanceId)
  }

  public state(instanceId: string): UiFrameworkWidgetInstanceState {
    const widget = this.widgets.get(instanceId)
    if (!widget) throw new Error(`Widget instance "${instanceId}" is not mounted.`)
    return {
      id: widget.id,
      typeId: widget.typeId,
      lifecycle: widget.lifecycle,
      binding: widget.binding ? { ...widget.binding } : null,
      previewBinding: widget.previewBinding ? { ...widget.previewBinding } : null,
      subscriptionCount: widget.subscriptions.size
    }
  }

  public widgetOneProjection(instanceId: string, kind: "chronological" | "hierarchical" = "chronological", limit = 100): UiFrameworkWidgetProjection {
    this.requireMounted(instanceId)
    const boundedLimit = Math.min(1000, Math.max(1, Math.floor(limit)))
    const result = this.journal.query({ kind: kind === "chronological" ? "events" : "blobs", limit: boundedLimit })
    if (kind === "chronological") {
      const data = (result.data as UiFrameworkEnvelope[] | null) ?? []
      return { kind, data, objectCount: data.length }
    }
    const blobs = (result.data as SessionBlob[] | null) ?? []
    const data = [...blobs].sort((left, right) => left.startedAt - right.startedAt)
    return { kind, data, objectCount: data.length }
  }

  public chronological(instanceId: string, limit = 100): UiFrameworkWidgetProjection {
    return this.widgetOneProjection(instanceId, "chronological", limit)
  }

  public hierarchical(instanceId: string, limit = 100): UiFrameworkWidgetProjection {
    return this.widgetOneProjection(instanceId, "hierarchical", limit)
  }

  public genericInspector(instanceId: string, objectId: string): UiFrameworkGenericInspectorResult {
    this.requireMounted(instanceId)
    const events = this.journal.events(1000)
    const event = events.find((entry) => entry.id === objectId || entry.producerId === objectId)
    if (event) {
      const payload = this.payloadStages(event.payload)
      return {
        objectId,
        category: event.category,
        source: event.source,
        title: event.title ?? event.category,
        description: event.description ?? null,
        payload,
        available: true
      }
    }
    const blob = this.journal.blobs().find((entry) => entry.id === objectId)
    if (blob) {
      const payload = this.payloadStages({
        blobId: blob.id,
        category: blob.category,
        state: blob.state,
        operationId: blob.operationId,
        executionId: blob.executionId,
        correlationId: blob.correlationId
      })
      return {
        objectId,
        category: blob.category,
        source: blob.source,
        title: blob.title ?? blob.category,
        description: blob.description,
        payload,
        available: true
      }
    }
    return {
      objectId,
      category: "unknown",
      source: "unknown",
      title: "Unknown object",
      description: null,
      payload: this.payloadStages({ unavailable: true }),
      available: false
    }
  }

  public inspectObject(instanceId: string, objectId: string): UiFrameworkGenericInspectorResult {
    return this.genericInspector(instanceId, objectId)
  }

  public registerFlexResolver(category: string, widgetTypeId: string): void {
    if (!this.registry.type(widgetTypeId)) throw new Error(`Unknown widget type "${widgetTypeId}".`)
    this.resolvers.set(category, widgetTypeId)
  }

  public resolveFlex(category: string): string {
    return this.resolvers.get(category) ?? "widget-one"
  }

  public registerProviderCapability(capability: UiFrameworkWidgetCapability): void {
    this.providers.set(capability.id, { ...capability, capabilities: { ...capability.capabilities } })
  }

  public providerCapability(id: string): UiFrameworkWidgetCapability | undefined {
    const capability = this.providers.get(id)
    if (!capability) return undefined
    return { ...capability, capabilities: { ...capability.capabilities } }
  }

  public providerCapabilities(): UiFrameworkWidgetCapability[] {
    return [...this.providers.values()].map((entry) => ({ ...entry, capabilities: { ...entry.capabilities } }))
  }

  public subscribe(instanceId: string, listener: () => void, params?: Parameters<WidgetZeroSessionJournal["subscribe"]>[0]): () => void {
    const widget = this.requireMounted(instanceId)
    const unsubscribe = this.journal.subscribe(params ?? { kind: "events" }, listener)
    widget.subscriptions.add(unsubscribe)
    return () => {
      unsubscribe()
      widget.subscriptions.delete(unsubscribe)
    }
  }

  private payloadStages(raw: unknown): UiFrameworkWidgetPayloadStages {
    let decoded: unknown = raw
    if (typeof raw === "string") {
      try {
        decoded = JSON.parse(raw)
      } catch {
        decoded = { unavailable: "malformed JSON", rawPreview: raw.slice(0, 1024) }
      }
    }
    let normalized: unknown = decoded
    try {
      normalized = decoded && typeof decoded === "object" ? JSON.parse(JSON.stringify(decoded)) : decoded
    } catch {
      normalized = { unavailable: "normalization failed" }
    }
    const effective = normalized
    const delivered = effective
    return { raw, decoded, normalized, effective, delivered }
  }

  private requireMounted(instanceId: string): MountedWidget {
    const widget = this.widgets.get(instanceId)
    if (!widget) throw new Error(`Widget instance "${instanceId}" is not mounted.`)
    if (widget.lifecycle === "disposed" || widget.lifecycle === "unmounted") {
      throw new Error(`Widget instance "${instanceId}" is ${widget.lifecycle}.`)
    }
    return widget
  }

  private unsubscribeAll(widget: MountedWidget): void {
    for (const unsubscribe of [...widget.subscriptions]) unsubscribe()
    widget.subscriptions.clear()
  }
}
