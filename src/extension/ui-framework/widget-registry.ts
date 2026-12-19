export interface UiFrameworkWidgetTypeRegistration {
  id: string
  title: string
  /** Menu grouping metadata; the canvas never hardcodes category names. */
  category: string
  kind: "widget-one" | "widget-flex" | "custom"
  readOnly: true
}

export interface UiFrameworkWidgetInstanceRegistration {
  id: string
  typeId: string
  workSessionId?: string
  parameters: Record<string, unknown>
}

export class UiFrameworkWidgetRegistry {
  private readonly types = new Map<string, UiFrameworkWidgetTypeRegistration>()
  private readonly instances = new Map<string, UiFrameworkWidgetInstanceRegistration>()

  public constructor() {
    this.registerType({ id: "widget-one", title: "Widget One", category: "Core", kind: "widget-one", readOnly: true })
    this.registerType({ id: "widget-flex", title: "Widget Flex", category: "Core", kind: "widget-flex", readOnly: true })
    this.registerType({ id: "resource-monitor", title: "Resource Monitor", category: "Diagnostics", kind: "custom", readOnly: true })
    this.registerType({ id: "pipeline-monitor", title: "Pipeline Monitor", category: "Diagnostics", kind: "custom", readOnly: true })
    this.registerType({ id: "native-engine-diagnostics", title: "Native Engine Diagnostics", category: "Diagnostics", kind: "custom", readOnly: true })
    this.registerType({ id: "native-engine-inference", title: "Native Engine Inference", category: "Diagnostics", kind: "custom", readOnly: true })
    this.registerType({ id: "native-session-context", title: "Native Session & Context", category: "Diagnostics", kind: "custom", readOnly: true })
    this.registerType({ id: "native-agent-chat", title: "Native Agent Chat", category: "Agent", kind: "custom", readOnly: true })
    this.registerType({ id: "classic-conversation", title: "Classic Conversation", category: "Classic", kind: "custom", readOnly: true })
    this.registerType({ id: "classic-composer", title: "Classic Composer", category: "Classic", kind: "custom", readOnly: true })
    this.registerType({ id: "classic-live-status", title: "Classic Live Status", category: "Classic", kind: "custom", readOnly: true })
    this.registerType({ id: "classic-todo", title: "Classic TODO", category: "Classic", kind: "custom", readOnly: true })
    this.registerType({ id: "clock", title: "Clock", category: "Utilities", kind: "custom", readOnly: true })
  }

  public registerType(registration: UiFrameworkWidgetTypeRegistration): void {
    if (this.types.has(registration.id)) throw new Error(`Widget type "${registration.id}" already exists.`)
    this.types.set(registration.id, { ...registration, readOnly: true })
  }

  public registerInstance(registration: UiFrameworkWidgetInstanceRegistration): void {
    if (!this.types.has(registration.typeId)) throw new Error(`Unknown widget type "${registration.typeId}".`)
    if (this.instances.has(registration.id)) throw new Error(`Widget instance "${registration.id}" already exists.`)
    this.instances.set(registration.id, {
      ...registration,
      parameters: { ...registration.parameters }
    })
  }

  public type(id: string): UiFrameworkWidgetTypeRegistration | undefined {
    const registration = this.types.get(id)
    return registration ? { ...registration } : undefined
  }

  public instance(id: string): UiFrameworkWidgetInstanceRegistration | undefined {
    const registration = this.instances.get(id)
    return registration
      ? { ...registration, parameters: { ...registration.parameters } }
      : undefined
  }

  public typesSnapshot(): UiFrameworkWidgetTypeRegistration[] {
    return [...this.types.values()].map((registration) => ({ ...registration }))
  }

  public instancesSnapshot(): UiFrameworkWidgetInstanceRegistration[] {
    return [...this.instances.values()].map((registration) => ({
      ...registration,
      parameters: { ...registration.parameters }
    }))
  }

  public unregisterInstance(id: string): boolean {
    return this.instances.delete(id)
  }
}
