import type { ServerEventName, ServerPayloadOf } from "../common/messaging/protocol"
import type { ExtensionBridge } from "./messaging/bridge"

export interface LiveObservationEntry {
  type: ServerEventName
  data: unknown
  observedAt: number
  sequence: number
}

export class LiveObservationHub {
  private readonly _observers = new Set<ExtensionBridge>()
  private readonly _journal: LiveObservationEntry[] = []
  private _sequence = 0

  public constructor(private readonly _limit = 200) {}

  public subscribe(bridge: ExtensionBridge): () => void {
    this._observers.add(bridge)
    for (const entry of this._journal) {
      bridge.emitObserved(entry.type, entry.data as never)
    }
    return () => {
      this._observers.delete(bridge)
    }
  }

  public publish<K extends ServerEventName>(type: K, data?: ServerPayloadOf<K>): void {
    this._journal.push({
      type,
      data,
      observedAt: Date.now(),
      sequence: ++this._sequence
    })
    if (this._journal.length > this._limit) {
      this._journal.shift()
    }
    for (const observer of this._observers) {
      observer.emitObserved(type, data)
    }
  }

  public snapshot(): LiveObservationEntry[] {
    return this._journal.map((entry) => ({ ...entry }))
  }

  public clear(): void {
    this._journal.length = 0
  }
}
