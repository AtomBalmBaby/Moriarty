import type { ServerEventName, ServerPayloadOf } from "../common/messaging/protocol"
import { redactSecrets } from "../common/secret-shield"
import type { ExtensionBridge } from "./messaging/bridge"

export interface LiveObservationEntry {
  type: ServerEventName
  data: unknown
  observedAt: number
  sequence: number
}

const OBSERVABLE_TYPES = new Set<ServerEventName>([
  "twinny-add-message",
  "twinny-on-completion",
  "twinny-on-loading",
  "twinny-inference-progress",
  "twinny-on-reasoning",
  "twinny-stop-generation",
  "twinny-tool-steps",
  "twinny-reply-steps",
  "twinny.todo.changed"
])

const CREDENTIAL_FIELD =
  /^(?:api[_-]?key|apikey|authorization|auth[_-]?token|access[_-]?token|bearer|client[_-]?secret|credential(?:s)?|password|passwd|private[_-]?key|secret|token)$/i

export const isUiLabObservableType = (type: ServerEventName): boolean =>
  OBSERVABLE_TYPES.has(type)

export const redactLiveObservationPayload = (value: unknown): unknown => {
  if (typeof value === "string") return redactSecrets(value)
  if (Array.isArray(value)) return value.map(redactLiveObservationPayload)
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) {
      result[key] = CREDENTIAL_FIELD.test(key)
        ? "[credential withheld]"
        : redactLiveObservationPayload(child)
    }
    return result
  }
  return value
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
    if (!isUiLabObservableType(type)) return
    const presentationData = redactLiveObservationPayload(data)
    this._journal.push({
      type,
      data: presentationData,
      observedAt: Date.now(),
      sequence: ++this._sequence
    })
    if (this._journal.length > this._limit) {
      this._journal.shift()
    }
    for (const observer of this._observers) {
      observer.emitObserved(type, presentationData as never)
    }
  }

  public snapshot(): LiveObservationEntry[] {
    return this._journal.map((entry) => ({ ...entry }))
  }

  public clear(): void {
    this._journal.length = 0
  }
}
