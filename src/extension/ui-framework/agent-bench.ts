import type { UiFrameworkEnvelope, UiFrameworkSource } from "../../common/ui-framework/pipeline"
import type { UiLabReplayFixture, UiLabReplayEvent, UiLabPresentationState } from "../../common/messaging/protocol"
import type { WidgetZeroSessionJournal } from "./session-journal"
import type { UiFrameworkWidgetRuntime } from "./widget-runtime"

export interface AgentBenchViewSnapshot {
  source: UiFrameworkSource
  events: UiFrameworkEnvelope[]
  revision: number
}

export interface AgentBenchPlaybackMetrics {
  eventCount: number
  elapsedMs: number
  throughputPerSecond: number
  driftMs: number
}

/**
 * What the Agent Bench surfaces have initialised, so a blank canvas can be told
 * apart from a surface that never acquired its host.
 */
export interface AgentBenchInitializationStatus {
  /** Surface names that hold a bench host, such as "panel" and "view". */
  surfaces: string[]
  hosts: number
  panelOpen: boolean
  retainedEvents: number
  journalRevision: number
  benchAvailable: boolean
}

export class UiFrameworkAgentBench {
  private readonly subscriptions = new Set<() => void>()
  private activeHostCount = 0
  private activeRecorderCount = 0
  private presentation: UiLabPresentationState = {}

  public constructor(
    private readonly journal: WidgetZeroSessionJournal,
    private readonly runtime: UiFrameworkWidgetRuntime
  ) {}

  public acquireHost(instanceId: string): () => void {
    this.activeHostCount++
    try {
      this.runtime.mount(instanceId)
    } catch (error) {
      if (!(error instanceof Error) || !/already mounted/.test(error.message)) throw error
    }
    let released = false
    return () => 
    {
      if (released) return
      released = true
      this.activeHostCount = Math.max(0, this.activeHostCount - 1)
      // A surface leaving must not unmount the widget another surface still
      // reads: relocating the Bench from panel to view would otherwise drop the
      // live view's widget and leave its canvas uninitialised.
      if (this.activeHostCount > 0) return
      this.unsubscribeWidget()
      this.runtime.unmount(instanceId)
    }
  }

  public acquireRecorder(): () => void {
    if (this.activeRecorderCount !== 0) throw new Error("Agent Bench already has an active recorder.")
    this.activeRecorderCount++
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeRecorderCount = 0
      this.unsubscribeWidget()
    }
  }

  public subscribe(source: UiFrameworkSource, listener: (snapshot: AgentBenchViewSnapshot) => void, instanceId: string): () => void {
    this.runtime.state(instanceId)
    let released = false
    const unsubscribe = this.runtime.subscribe(instanceId, () => {
      listener(this.view(source))
    }, { kind: "events", source })
    const release = () => {
      if (released) return
      released = true
      unsubscribe()
      this.subscriptions.delete(release)
    }
    this.subscriptions.add(release)
    return release
  }
  public view(source: UiFrameworkSource, limit = 1000): AgentBenchViewSnapshot {
    return {
      source,
      events: this.journal.events(Math.min(10_000, Math.max(1, limit))).filter((event) => event.source === source),
      revision: this.journal.metrics().journalRevision
    }
  }

  public projectedReplay(fixture: UiLabReplayFixture, endIndex: number): UiLabReplayEvent[] {
    return fixture.events.slice(0, Math.min(fixture.events.length, Math.max(0, endIndex + 1))).map((event) => ({ ...event }))
  }

  public setPresentation(state: UiLabPresentationState): UiLabPresentationState {
    this.presentation = { ...this.presentation, ...state }
    return this.presentationState()
  }

  public presentationState(): UiLabPresentationState {
    return { ...this.presentation }
  }

  public reloadPresentation(state: UiLabPresentationState): UiLabPresentationState {
    this.presentation = { ...state }
    return this.presentationState()
  }

  public playbackMetrics(events: UiLabReplayEvent[], elapsedMs: number, driftMs = 0): AgentBenchPlaybackMetrics {
    const boundedElapsedMs = Math.max(1, elapsedMs)
    return {
      eventCount: events.length,
      elapsedMs: boundedElapsedMs,
      throughputPerSecond: Math.round((events.length * 1000) / boundedElapsedMs),
      driftMs: Math.max(0, driftMs)
    }
  }

  public reattach(instanceId: string): void {
    this.unsubscribeWidget()
    this.runtime.reattach(instanceId)
  }

  public dispose(instanceId: string): void {
    this.unsubscribeWidget()
    this.runtime.dispose(instanceId)
  }

  public hostMetrics(): { hostCount: number; recorderCount: number; subscriptionCount: number } {
    return {
      hostCount: this.activeHostCount,
      recorderCount: this.activeRecorderCount,
      subscriptionCount: this.subscriptions.size
    }
  }

  private unsubscribeWidget(): void {
    for (const unsubscribe of [...this.subscriptions]) unsubscribe()
    this.subscriptions.clear()
  }
}

export const AgentBenchReconstructor = UiFrameworkAgentBench
