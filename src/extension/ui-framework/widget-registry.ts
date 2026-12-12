export interface UiFrameworkWidgetTypeRegistration {
  id: string
  title: string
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
    this.registerType({ id: "widget-one", title: "Widget One", kind: "widget-one", readOnly: true })
    this.registerType({ id: "widget-flex", title: "Widget Flex", kind: "widget-flex", readOnly: true })
    this.registerType({ id: "resource-monitor", title: "Resource Monitor", kind: "custom", readOnly: true })
    this.registerType({ id: "pipeline-monitor", title: "Pipeline Monitor", kind: "custom", readOnly: true })
    this.registerType({ id: "classic-conversation", title: "Classic Conversation", kind: "custom", readOnly: true })
    this.registerType({ id: "classic-composer", title: "Classic Composer", kind: "custom", readOnly: true })
    this.registerType({ id: "classic-live-status", title: "Classic Live Status", kind: "custom", readOnly: true })
    this.registerType({ id: "classic-todo", title: "Classic TODO", kind: "custom", readOnly: true })
    this.registerType({ id: "clock", title: "Clock", kind: "custom", readOnly: true })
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
