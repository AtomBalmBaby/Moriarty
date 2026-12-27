import type { UiFrameworkEnvelope } from "../../common/ui-framework/pipeline"
import type { UiFrameworkWidgetManager } from "./widget-manager"
import type { UiFrameworkWidgetRegistry } from "./widget-registry"
import type { UiFrameworkWidgetRuntime, UiFrameworkWidgetInstanceState } from "./widget-runtime"
import type { WidgetZeroSessionJournal, SessionJournalSubscription } from "./session-journal"

export interface ClassicCompositionOptions {
  workSessionId: string
  historyLimit?: number
}

export interface ClassicCompositionSnapshot {
  conversation: UiFrameworkWidgetInstanceState
  composer: UiFrameworkWidgetInstanceState
  status: UiFrameworkWidgetInstanceState
  todo: UiFrameworkWidgetInstanceState
  events: UiFrameworkEnvelope[]
}

export class UiFrameworkClassicComposition {
  private readonly historyLimit: number
  private subscription: SessionJournalSubscription | undefined
  private events: UiFrameworkEnvelope[] = []

  public constructor(
    private readonly journal: WidgetZeroSessionJournal,
    private readonly runtime: UiFrameworkWidgetRuntime,
    private readonly registry: UiFrameworkWidgetRegistry,
    private readonly manager: UiFrameworkWidgetManager,
    private readonly options: ClassicCompositionOptions
  ) {
    this.historyLimit = Math.max(1, options.historyLimit ?? 500)
  }

  public compose(): ClassicCompositionSnapshot {
    const workSessionId = this.options.workSessionId
    const ids = ["classic-conversation", "classic-composer", "classic-live-status", "classic-todo"]
    for (const id of ids) {
      const typeId = id === "classic-conversation" ? "classic-conversation"
        : id === "classic-composer" ? "classic-composer"
        : id === "classic-live-status" ? "classic-live-status"
        : "classic-todo"
      const canvas = id === "classic-conversation" ? "primary-sidebar" : "lower-panel"
      if (!this.registry.instance(id)) {
        this.manager.create(id, typeId, canvas)
      } else {
        try { this.runtime.mount(id) } catch { /* re-attach existing mounted widget */ }
        try { this.manager.move(id, canvas) } catch { /* layout was restored elsewhere */ }
      }
    }

    this.subscription?.unsubscribe()
    this.subscription = this.journal.subscribeQuery({
      kind: "chronological-range",
      workSessionId,
      cursor: undefined,
      limit: this.historyLimit
    }, (result) => {
      const incoming = Array.isArray(result.data) ? result.data as UiFrameworkEnvelope[] : []
      this.events = this.events.length > 0
        ? this.incrementalMerge(this.events, incoming)
        : incoming.slice(-this.historyLimit)
    }, {
      deliverInitial: true,
      changedOnly: true
    })

    return {
      conversation: this.runtime.state("classic-conversation"),
      composer: this.runtime.state("classic-composer"),
      status: this.runtime.state("classic-live-status"),
      todo: this.runtime.state("classic-todo"),
      events: [...this.events]
    }
  }

  public snapshot(): ClassicCompositionSnapshot {
    return {
      conversation: this.runtime.state("classic-conversation"),
      composer: this.runtime.state("classic-composer"),
      status: this.runtime.state("classic-live-status"),
      todo: this.runtime.state("classic-todo"),
      events: [...this.events]
    }
  }

  public dispose(): void {
    this.subscription?.unsubscribe()
    this.subscription = undefined
    for (const id of ["classic-conversation", "classic-composer", "classic-live-status", "classic-todo"]) {
      this.runtime.unmount(id)
    }
  }

  private incrementalMerge(existing: UiFrameworkEnvelope[], incoming: UiFrameworkEnvelope[]): UiFrameworkEnvelope[] {
    const byId = new Map(existing.map((event) => [event.id, event]))
    for (const event of incoming) byId.set(event.id, event)
    return [...byId.values()].slice(-this.historyLimit)
  }
}
