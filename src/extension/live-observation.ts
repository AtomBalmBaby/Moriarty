import type {
  ServerEventName,
  ServerPayloadOf,
  UiLabObservationMetrics,
  UiLabObservationUpdate,
  UiLabReplayEvent,
  UiLabReplayFixture,
  UiLabRecordingPackage,
  UiLabImportRecordingResult,
  UiLabSyntheticGenerationMetadata
} from "../common/messaging/protocol"
import { redactSecrets } from "../common/secret-shield"
import type { ExtensionContext } from "vscode"
import type { ExtensionBridge } from "./messaging/bridge"
import { uiFrameworkPipeline } from "./ui-framework/pipeline-hub"
import { UiLabReplayStore } from "./ui-lab-replay-store"

export interface LiveObservationEntry {
  type: ServerEventName
  data: unknown
  observedAt: number
  sequence: number
  count: number
  firstObservedAt: number
  lastObservedAt: number
  operationId?: string
  coalescedKind: "single" | "exact" | "cumulative" | "meaningful"
  retainedPayloadBytes: number
  updates: UiLabObservationUpdate[]
}

export interface ObservationFilterConfig {
  cumulativeWindowMs: number
  exactDuplicateWindowMs: number
  journalLimit: number
  unfilteredLimit: number
}

export const DEFAULT_OBSERVATION_FILTER_CONFIG: ObservationFilterConfig = {
  cumulativeWindowMs: 250,
  exactDuplicateWindowMs: 1000,
  journalLimit: 200,
  unfilteredLimit: 2000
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
  "twinny.todo.changed",
  "twinny-notification"
])

const CREDENTIAL_FIELD =
  /^(?:api[_-]?key|apikey|authorization|auth[_-]?token|access[_-]?token|bearer|client[_-]?secret|credential(?:s)?|password|passwd|private[_-]?key|secret|token)$/i

export const UI_LAB_RECORDING_FORMAT = "moriarty-agent-bench-recording"
export const UI_LAB_RECORDING_FORMAT_VERSION = 1
export const UI_LAB_RECORDING_MAX_BYTES = 50 * 1024 * 1024
export const UI_LAB_RECORDING_MAX_EVENTS = 10000

export class UiLabRecordingValidationError extends Error {}

export const validateUiLabRecordingPackage = (value: unknown): UiLabRecordingPackage => {
  const json = JSON.stringify(value)
  if (!json || Buffer.byteLength(json, "utf8") > UI_LAB_RECORDING_MAX_BYTES) {
    throw new UiLabRecordingValidationError("Recording is too large.")
  }
  if (!value || typeof value !== "object") throw new UiLabRecordingValidationError("Recording must be a JSON object.")
  const pkg = value as Record<string, unknown>
  if (pkg.format !== UI_LAB_RECORDING_FORMAT) throw new UiLabRecordingValidationError("Unsupported recording format.")
  if (pkg.formatVersion !== UI_LAB_RECORDING_FORMAT_VERSION) throw new UiLabRecordingValidationError("Unsupported recording format version.")
  if (!pkg.metadata || typeof pkg.metadata !== "object") throw new UiLabRecordingValidationError("Recording metadata is missing.")
  if (!pkg.retention || typeof pkg.retention !== "object") throw new UiLabRecordingValidationError("Recording retention metadata is missing.")
  if (!pkg.counts || typeof pkg.counts !== "object") throw new UiLabRecordingValidationError("Recording event counts are missing.")
  if (!Array.isArray(pkg.events)) throw new UiLabRecordingValidationError("Recording events are missing.")
  if (pkg.events.length > UI_LAB_RECORDING_MAX_EVENTS) throw new UiLabRecordingValidationError("Recording contains too many events.")

  const events: UiLabReplayEvent[] = []
  const sequences = new Set<number>()
  for (const item of pkg.events) {
    if (!item || typeof item !== "object") throw new UiLabRecordingValidationError("Recording contains an invalid event.")
    const event = item as Record<string, unknown>
    if (
      typeof event.id !== "string" ||
      typeof event.sequence !== "number" ||
      !Number.isInteger(event.sequence) ||
      typeof event.recordedAt !== "number" ||
      !Number.isFinite(event.recordedAt) ||
      typeof event.type !== "string" ||
      !isUiLabObservableType(event.type as ServerEventName) ||
      !["recorded", "reconstructed"].includes(String(event.fidelity)) ||
      !["recorded", "unavailable"].includes(String(event.timingFidelity)) ||
      !["event", "delta", "checkpoint"].includes(String(event.recordingKind))
    ) {
      throw new UiLabRecordingValidationError("Recording contains an invalid event structure.")
    }
    if (sequences.has(event.sequence)) throw new UiLabRecordingValidationError("Recording contains duplicate event sequences.")
    sequences.add(event.sequence)
    events.push({
      id: event.id,
      sequence: event.sequence,
      recordedAt: event.recordedAt,
      type: event.type,
      data: redactLiveObservationPayload(event.data),
      fidelity: event.fidelity as UiLabReplayEvent["fidelity"],
      timingFidelity: event.timingFidelity as UiLabReplayEvent["timingFidelity"],
      recordingKind: event.recordingKind as UiLabReplayEvent["recordingKind"],
      ...(typeof event.streamId === "string" ? { streamId: event.streamId } : {}),
      ...(["start", "update", "end", "boundary"].includes(String(event.lifecycle))
        ? { lifecycle: event.lifecycle as UiLabReplayEvent["lifecycle"] }
        : {}),
      ...(typeof event.baseSequence === "number" ? { baseSequence: event.baseSequence } : {}),
      ...(typeof event.replacement === "boolean" ? { replacement: event.replacement } : {}),
      ...(event.textChange && typeof event.textChange === "object"
        ? { textChange: event.textChange as UiLabReplayEvent["textChange"] }
        : {}),
      ...(event.patch && typeof event.patch === "object"
        ? { patch: redactLiveObservationPayload(event.patch) as Record<string, unknown> }
        : {})
    })
  }

  const metadata = pkg.metadata as Record<string, unknown>
  if (
    typeof metadata.id !== "string" ||
    typeof metadata.title !== "string" ||
    !["live", "history", "imported", "synthetic"].includes(String(metadata.source)) ||
    typeof metadata.createdAt !== "number" ||
    typeof metadata.exportedAt !== "number" ||
    !["recorded", "mixed", "unavailable"].includes(String(metadata.timingFidelity)) ||
    !["recorded", "reconstructed"].includes(String(metadata.rawPayloadFidelity))
  ) {
    throw new UiLabRecordingValidationError("Recording metadata is incomplete.")
  }

  let syntheticGeneration: UiLabSyntheticGenerationMetadata | undefined
  if (metadata.syntheticGeneration && typeof metadata.syntheticGeneration === "object") {
    const generation = metadata.syntheticGeneration as Record<string, unknown>
    if (
      typeof generation.seed === "number" &&
      ["ordinary", "reasoning", "progress", "tools", "adversarial"].includes(String(generation.profile)) &&
      generation.config &&
      typeof generation.config === "object"
    ) {
      syntheticGeneration = generation as unknown as UiLabSyntheticGenerationMetadata
    }
  }

  const retention = pkg.retention as Record<string, unknown>
  const counts = pkg.counts as Record<string, unknown>
  if (
    typeof retention.limit !== "number" ||
    typeof retention.capturedEventCount !== "number" ||
    typeof retention.retainedEventCount !== "number" ||
    typeof retention.truncated !== "boolean" ||
    typeof retention.droppedEventCount !== "number" ||
    typeof counts.events !== "number" ||
    typeof counts.deltas !== "number" ||
    typeof counts.checkpoints !== "number" ||
    !counts.byType || typeof counts.byType !== "object"
  ) {
    throw new UiLabRecordingValidationError("Recording summary metadata is incomplete.")
  }
  if (
    (counts.events as number) !== events.length ||
    (retention.retainedEventCount as number) !== events.length
  ) {
    throw new UiLabRecordingValidationError("Recording event counts are incomplete or inconsistent.")
  }

  return {
    format: UI_LAB_RECORDING_FORMAT,
    formatVersion: UI_LAB_RECORDING_FORMAT_VERSION,
    metadata: {
      id: metadata.id,
      title: metadata.title,
      source: metadata.source === "synthetic" ? "synthetic" : "imported",
      createdAt: metadata.createdAt,
      exportedAt: typeof metadata.exportedAt === "number" ? metadata.exportedAt : Date.now(),
      timingFidelity: metadata.timingFidelity as UiLabReplayFixture["timingFidelity"],
      rawPayloadFidelity: metadata.rawPayloadFidelity as UiLabReplayFixture["rawPayloadFidelity"],
      ...(syntheticGeneration ? { syntheticGeneration } : {})
    },
    retention: retention as UiLabRecordingPackage["retention"],
    counts: counts as UiLabRecordingPackage["counts"],
    events
  }
}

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
  private readonly _unfilteredJournal: LiveObservationEntry[] = []
  private readonly _replayEvents: UiLabReplayEvent[] = []
  private readonly _importedFixtures = new Map<string, UiLabReplayFixture>()
  private readonly _replayLimit = 2000
  private readonly _checkpointEvery = 25
  private _capturedReplayEventCount = 0
  private _droppedReplayEventCount = 0
  private _context?: ExtensionContext
  private _replayStore?: UiLabReplayStore
  private readonly _pendingReplayEvents: UiLabReplayEvent[] = []
  private _replayPersistTimer?: ReturnType<typeof setTimeout>
  private _fixtureLoaded = false
  private readonly _lastFullReplayData = new Map<string, unknown>()
  private readonly _completePayloadByKey = new Map<string, unknown>()
  private _filterConfig: ObservationFilterConfig
  private _sequence = 0

  public constructor(
    private readonly _limit = DEFAULT_OBSERVATION_FILTER_CONFIG.journalLimit,
    filterConfig?: Partial<ObservationFilterConfig>
  ) {
    this._filterConfig = {
      ...DEFAULT_OBSERVATION_FILTER_CONFIG,
      journalLimit: _limit,
      ...filterConfig
    }
  }

  public setFilterConfig(config: Partial<ObservationFilterConfig>): void {
    this._filterConfig = { ...this._filterConfig, ...config }
  }

  public configureReplayStorage(context: ExtensionContext): void {
    this._context = context
    if (this._fixtureLoaded) return
    this._fixtureLoaded = true
    this._replayStore = new UiLabReplayStore(context)
    const stored = this._replayStore.load()
    if (stored.length) {
      this._replayEvents.push(...stored)
      this._sequence = Math.max(this._sequence, ...stored.map((event) => event.sequence))
    }
  }

  public replayFixture(): UiLabReplayFixture {
    return {
      id: "live-capture",
      title: "Live capture",
      source: "live",
      createdAt: this._replayEvents[0]?.recordedAt ?? Date.now(),
      timingFidelity: this._replayEvents.length ? "recorded" : "unavailable",
      rawPayloadFidelity: "recorded",
      events: this._replayEvents.map((event) => ({ ...event }))
    }
  }

  public replayFixtureSummaries(): Array<Omit<UiLabReplayFixture, "events">> {
    const fixture = this.replayFixture()
    const summary: Omit<UiLabReplayFixture, "events"> = {
      id: fixture.id,
      title: fixture.title,
      source: fixture.source,
      createdAt: fixture.createdAt,
      timingFidelity: fixture.timingFidelity,
      rawPayloadFidelity: fixture.rawPayloadFidelity
    }
    const imported = [...this._importedFixtures.values()].map((entry) => ({
      id: entry.id,
      title: entry.title,
      source: entry.source,
      createdAt: entry.createdAt,
      timingFidelity: entry.timingFidelity,
      rawPayloadFidelity: entry.rawPayloadFidelity
    })).filter((entry) => entry.source !== "synthetic")
    return [summary, ...imported]
  }

  public replayFixtureById(id: string): UiLabReplayFixture | undefined {
    const fixture = id === "live-capture"
      ? this.replayFixture()
      : this._importedFixtures.get(id)
    if (!fixture) return undefined
    for (const event of fixture.events) {
      uiFrameworkPipeline.publish({
        source: fixture.source === "synthetic" ? "synthetic" : "replay",
        workSessionId: fixture.id,
        sourceSessionId: `replay-${fixture.id}`,
        producerId: `replay:${fixture.id}:${event.sequence}`,
        category: event.type,
        role: event.lifecycle === "start" || event.lifecycle === "end"
          ? "lifecycle"
          : "fragment",
        lifecycle: event.lifecycle === "start"
          ? "created"
          : event.lifecycle === "update"
            ? "updated"
            : event.lifecycle === "end"
              ? "completed"
              : "boundary",
        ...(typeof event.streamId === "string" ? { requestId: event.streamId } : {}),
        operationId: this.operationIdOf(event.data),
        timestamp: event.recordedAt,
        payload: event.data
      })
    }
    return fixture
  }

  public syntheticFixtureSummaries(): Array<Omit<UiLabReplayFixture, "events">> {
    return [...this._importedFixtures.values()]
      .filter((fixture) => fixture.source === "synthetic")
      .map((fixture) => ({
        id: fixture.id,
        title: fixture.title,
        source: fixture.source,
        createdAt: fixture.createdAt,
        timingFidelity: fixture.timingFidelity,
        rawPayloadFidelity: fixture.rawPayloadFidelity,
        syntheticGeneration: fixture.syntheticGeneration
      }))
  }

  public removeSyntheticImportedFixtures(): number {
    let removed = 0
    for (const [id, fixture] of this._importedFixtures) {
      if (fixture.source === "synthetic") {
        this._importedFixtures.delete(id)
        removed++
      }
    }
    return removed
  }

  public exportSyntheticFixturePackage(id: string): UiLabRecordingPackage | undefined {
    const fixture = this.replayFixtureById(id)
    if (!fixture || fixture.source !== "synthetic") return undefined
    const byType: Record<string, number> = {}
    for (const event of fixture.events) byType[event.type] = (byType[event.type] ?? 0) + 1
    const now = Date.now()
    return {
      format: UI_LAB_RECORDING_FORMAT,
      formatVersion: UI_LAB_RECORDING_FORMAT_VERSION,
      metadata: {
        id: fixture.id,
        title: fixture.title,
        source: "synthetic",
        createdAt: fixture.createdAt,
        exportedAt: now,
        timingFidelity: fixture.timingFidelity,
        rawPayloadFidelity: fixture.rawPayloadFidelity,
        ...(fixture.syntheticGeneration
          ? { syntheticGeneration: fixture.syntheticGeneration }
          : {})
      },
      retention: {
        limit: fixture.events.length,
        capturedEventCount: fixture.events.length,
        retainedEventCount: fixture.events.length,
        truncated: false,
        droppedEventCount: 0
      },
      counts: {
        events: fixture.events.length,
        deltas: fixture.events.filter((event) => event.recordingKind === "delta").length,
        checkpoints: fixture.events.filter((event) => event.recordingKind === "checkpoint").length,
        byType
      },
      events: fixture.events
    }
  }

  public exportRecording(): UiLabRecordingPackage {
    const events = this._replayEvents.map((event) => ({
      ...event,
      data: redactLiveObservationPayload(event.data),
      patch: event.patch ? redactLiveObservationPayload(event.patch) as Record<string, unknown> : undefined
    }))
    const byType: Record<string, number> = {}
    for (const event of events) byType[event.type] = (byType[event.type] ?? 0) + 1
    const now = Date.now()
    return {
      format: UI_LAB_RECORDING_FORMAT,
      formatVersion: UI_LAB_RECORDING_FORMAT_VERSION,
      metadata: {
        id: "live-capture",
        title: "Live capture",
        source: "live",
        createdAt: this._replayEvents[0]?.recordedAt ?? now,
        exportedAt: now,
        timingFidelity: this._replayEvents.length ? "recorded" : "unavailable",
        rawPayloadFidelity: "recorded"
      },
      retention: {
        limit: this._replayLimit,
        capturedEventCount: this._capturedReplayEventCount,
        retainedEventCount: events.length,
        truncated: this._droppedReplayEventCount > 0,
        droppedEventCount: this._droppedReplayEventCount
      },
      counts: {
        events: events.length,
        deltas: events.filter((event) => event.recordingKind === "delta").length,
        checkpoints: events.filter((event) => event.recordingKind === "checkpoint").length,
        byType
      },
      events
    }
  }

  public importRecordingPackage(value: unknown): UiLabImportRecordingResult {
    try {
      const pkg = validateUiLabRecordingPackage(value)
      const id = `imported-${Date.now().toString(36)}-${pkg.metadata.id.slice(0, 12)}`
      const fixture: UiLabReplayFixture = {
        id,
        title: `${pkg.metadata.title} (imported)`,
        source: pkg.metadata.source === "synthetic" ? "synthetic" : "imported",
        createdAt: pkg.metadata.createdAt,
        timingFidelity: pkg.metadata.timingFidelity,
        rawPayloadFidelity: pkg.metadata.rawPayloadFidelity,
        events: pkg.events,
        ...(pkg.metadata.syntheticGeneration
          ? { syntheticGeneration: pkg.metadata.syntheticGeneration }
          : {})
      }
      this._importedFixtures.set(id, fixture)
      if (fixture.source === "synthetic") {
        for (const event of fixture.events) {
          uiFrameworkPipeline.publish({
            source: "synthetic",
            workSessionId: id,
            sourceSessionId: `synthetic-import-${pkg.metadata.id}`,
            producerId: `synthetic-import:${id}:${event.sequence}`,
            category: event.type,
            role: event.lifecycle === "start" || event.lifecycle === "end"
              ? "lifecycle"
              : "fragment",
            lifecycle: event.lifecycle === "start"
              ? "created"
              : event.lifecycle === "update"
                ? "updated"
                : event.lifecycle === "end"
                  ? "completed"
                  : "boundary",
            operationId: this.operationIdOf(event.data),
            timestamp: event.recordedAt,
            payload: event.data
          } as never)
        }
      }
      return { imported: true, title: fixture.title, fixtureId: id, fixture }
    } catch (error) {
      return {
        imported: false,
        error: error instanceof UiLabRecordingValidationError
          ? error.message
          : "The recording could not be read."
      }
    }
  }

  private persistReplay(): void {
    if (!this._context || !this._replayStore) return
    if (this._replayPersistTimer) clearTimeout(this._replayPersistTimer)
    this._replayPersistTimer = setTimeout(() => {
      this._replayPersistTimer = undefined
      const pending = this._pendingReplayEvents.splice(0)
      if (pending.length) this._replayStore?.appendBatch(pending)
      this._replayStore?.flushMeta(this._replayEvents)
    }, 500)
  }

  private recordReplayEvent(type: ServerEventName, data: unknown, recordedAt: number): void {
    this._capturedReplayEventCount++
    const operationId = this.operationIdOf(data)
    const logicalKey = this.logicalKey(type, data, operationId)
    const previousFull = this._lastFullReplayData.get(logicalKey)
    if (previousFull && JSON.stringify(previousFull) === JSON.stringify(data)) return

    const previous = [...this._replayEvents].reverse().find((event) => {
      const eventOperationId = this.operationIdOf(event.data)
      return this.logicalKey(event.type, event.data, eventOperationId) === logicalKey
    })
    const sequence = ++this._sequence
    let replayData = data
    let recordingKind: UiLabReplayEvent["recordingKind"] = "event"
    let baseSequence: number | undefined
    let replacement = false
    let textChange: UiLabReplayEvent["textChange"]
    let patch: UiLabReplayEvent["patch"]

    if (previous && previousFull && previousFull !== data) {
      for (const field of ["text", "content"]) {
        const change = this.textChange(previousFull, data, field)
        if (!change) continue
        const before = (previousFull as Record<string, unknown>)[field] as string
        const after = (data as Record<string, unknown>)[field] as string
        textChange = change
        replayData = { [field]: change.inserted }
        recordingKind = "delta"
        baseSequence = previous.sequence
        replacement =
          typeof before === "string" &&
          typeof after === "string" &&
          !after.startsWith(before)
        if (replacement) {
          replayData = data
          recordingKind = "delta"
          replacement = true
        }
      }
      if (!textChange && previousFull && typeof previousFull === "object" && data && typeof data === "object") {
        const before = previousFull as Record<string, unknown>
        const after = data as Record<string, unknown>
        const changed: Record<string, unknown> = {}
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
          if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed[key] = after[key]
        }
        if (Object.keys(changed).length) {
          patch = changed
          replayData = changed
          recordingKind = "delta"
          baseSequence = previous.sequence
        }
      }
    }

    if (sequence % this._checkpointEvery === 0) {
      replayData = data
      recordingKind = "checkpoint"
      baseSequence = undefined
    }
    this._lastFullReplayData.set(logicalKey, data)

    const streamId = this.streamIdOf(type, data, operationId)
    const lifecycle = this.lifecycleOf(type)
    this._replayEvents.push({
      id: `replay-${sequence}`,
      sequence,
      recordedAt,
      type,
      data: replayData,
      fidelity: "recorded",
      timingFidelity: "recorded",
      recordingKind,
      ...(streamId === undefined ? {} : { streamId }),
      ...(lifecycle === undefined ? {} : { lifecycle }),
      replacement,
      ...(textChange === undefined ? {} : { textChange }),
      ...(patch === undefined ? {} : { patch }),
      ...(baseSequence === undefined ? {} : { baseSequence })
    })
    if (this._replayEvents.length > this._replayLimit) {
      this._replayEvents.shift()
      this._droppedReplayEventCount++
    }
    this._pendingReplayEvents.push(this._replayEvents.at(-1)!)
    if (this._pendingReplayEvents.length > this._replayLimit) this._pendingReplayEvents.shift()
    this.persistReplay()
  }

  public subscribe(bridge: ExtensionBridge): () => void {
    this._observers.add(bridge)
    for (const entry of this._journal) {
      bridge.emitObserved(entry.type, entry.data as never)
    }
    return () => {
      this._observers.delete(bridge)
    }
  }

  private operationIdOf(data: unknown): string | undefined {
    if (!data || typeof data !== "object") return undefined
    const value = data as Record<string, unknown>
    if (typeof value.operationId === "string") return value.operationId
    if (value.progress && typeof value.progress === "object") {
      const progress = value.progress as Record<string, unknown>
      if (typeof progress.operationId === "string") return progress.operationId
    }
    return undefined
  }

  private isPriority(type: ServerEventName): boolean {
    return ![
      "twinny-on-reasoning",
      "twinny-inference-progress"
    ].includes(type)
  }

  private completePayloadFor(
    type: ServerEventName,
    operationId: string | undefined,
    data: unknown
  ): unknown {
    const round =
      data && typeof data === "object"
        ? (data as Record<string, unknown>).round
        : undefined
    const key = `${type}:${operationId ?? "-"}:${typeof round === "string" ? round : "-"}`
    const previous = this._completePayloadByKey.get(key)
    if (!previous || !data || typeof data !== "object" || typeof previous !== "object") {
      this._completePayloadByKey.set(key, data)
      return data
    }
    const previousValue = previous as Record<string, unknown>
    const nextValue = data as Record<string, unknown>
    const complete = { ...nextValue }
    for (const field of ["text", "content"]) {
      const previousText = previousValue[field]
      const nextText = nextValue[field]
      if (typeof previousText !== "string" || typeof nextText !== "string") continue
      if (nextText.startsWith(previousText)) {
        complete[field] = nextText
      } else if (type === "twinny-on-reasoning") {
        complete[field] = `${previousText}${nextText}`
      }
    }
    this._completePayloadByKey.set(key, complete)
    return complete
  }

  private evictJournal(): void {
    const limit = this._filterConfig.journalLimit
    while (this._journal.length > limit) {
      const lowIndex = this._journal.findIndex((entry) => !this.isPriority(entry.type))
      if (lowIndex >= 0) this._journal.splice(lowIndex, 1)
      else this._journal.shift()
    }
  }

  public unfilteredSnapshot(): LiveObservationEntry[] {
    return this._unfilteredJournal.map((entry) => ({ ...entry, data: entry.data }))
  }

  private appendObservationUpdate(
    entry: LiveObservationEntry,
    sequence: number,
    observedAt: number,
    kind: "exact" | "cumulative" | "replacement" | "meaningful",
    previous: unknown,
    next: unknown
  ): void {
    let textChange: UiLabObservationUpdate["textChange"]
    for (const field of ["text", "content"]) {
      const change = this.textChange(previous, next, field)
      if (change) {
        textChange = change
        break
      }
    }
    let patch: Record<string, unknown> | undefined
    if (!textChange && previous && next && typeof previous === "object" && typeof next === "object") {
      const before = previous as Record<string, unknown>
      const after = next as Record<string, unknown>
      const changed: Record<string, unknown> = {}
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed[key] = after[key]
      }
      if (Object.keys(changed).length) patch = changed
    }
    const payloadBytes = Buffer.byteLength(JSON.stringify(next) ?? "null", "utf8")
    entry.updates.push({
      sequence,
      observedAt,
      kind,
      payloadBytes,
      ...(textChange === undefined ? {} : { textChange }),
      ...(patch === undefined ? {} : { patch })
    })
    if (entry.updates.length > 64) entry.updates.shift()
    entry.retainedPayloadBytes = Buffer.byteLength(JSON.stringify(entry.data) ?? "null", "utf8")
  }

  public metrics(): UiLabObservationMetrics {
    const bytes = (entries: Array<{ data: unknown }>) =>
      entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry.data) ?? "null", "utf8"), 0)
    let estimatedHeapBytes: number | undefined
    try {
      if (typeof process !== "undefined" && process.memoryUsage) {
        estimatedHeapBytes = process.memoryUsage().heapUsed
      }
    } catch {
      estimatedHeapBytes = undefined
    }
    return {
      filteredEntries: this._journal.length,
      unfilteredEntries: this._unfilteredJournal.length,
      replayEvents: this._replayEvents.length,
      filteredPayloadBytes: bytes(this._journal),
      unfilteredPayloadBytes: bytes(this._unfilteredJournal),
      replayPayloadBytes: bytes(this._replayEvents),
      estimatedHeapBytes
    }
  }

  private textChange(previous: unknown, next: unknown, field: string): UiLabObservationUpdate["textChange"] | undefined {
    if (!previous || !next || typeof previous !== "object" || typeof next !== "object") return undefined
    const before = (previous as Record<string, unknown>)[field]
    const after = (next as Record<string, unknown>)[field]
    if (typeof before !== "string" || typeof after !== "string" || before === after) return undefined
    let start = 0
    while (start < before.length && start < after.length && before[start] === after[start]) start++
    let beforeEnd = before.length
    let afterEnd = after.length
    while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
      beforeEnd--
      afterEnd--
    }
    return { field, start, end: beforeEnd, inserted: after.slice(start, afterEnd) }
  }

  private streamIdOf(type: string, data: unknown, operationId: string | undefined): string | undefined {
    if (operationId) return `${type}:${operationId}`
    if (data && typeof data === "object") {
      const value = data as Record<string, unknown>
      for (const field of ["requestId", "round", "id"]) {
        if (typeof value[field] === "string") return `${type}:${value[field]}`
      }
    }
    return `${type}:default`
  }

  private lifecycleOf(type: ServerEventName): UiLabReplayEvent["lifecycle"] | undefined {
    if (type === "twinny-on-loading") return "start"
    if (type === "twinny-stop-generation") return "end"
    if (type === "twinny-add-message" || type === "twinny-on-completion") return "boundary"
    if (type === "twinny-tool-steps" || type === "twinny-reply-steps" || type === "twinny.todo.changed") return "boundary"
    return "update"
  }

  private logicalKey(type: string, data: unknown, operationId: string | undefined): string {
    if (!data || typeof data !== "object") return `${type}:${operationId ?? "-"}`
    const value = data as Record<string, unknown>
    const round = typeof value.round === "string" ? value.round : undefined
    if (type === "twinny-on-reasoning" && round) return `${type}:${operationId ?? "-"}:${round}`
    if (type === "twinny-on-completion") {
      const messageId = typeof value.id === "string" ? value.id : undefined
      return `${type}:${operationId ?? "-"}:${messageId ?? "completion"}`
    }
    if (type === "twinny-inference-progress") {
      const requestId = typeof value.requestId === "string" ? value.requestId : undefined
      return `${type}:${operationId ?? "-"}:${requestId ?? "progress"}`
    }
    if (type === "twinny-tool-steps" && Array.isArray(data)) {
      const ids = data
        .map((step) => step && typeof step === "object" && typeof (step as Record<string, unknown>).id === "string"
          ? (step as Record<string, unknown>).id
          : undefined)
        .filter((id): id is string => !!id)
        .sort()
      return `${type}:${operationId ?? "-"}:${ids.join(",") || "steps"}`
    }
    if (type === "twinny-reply-steps" && Array.isArray(data)) {
      const ids = data
        .map((step) => step && typeof step === "object" && typeof (step as Record<string, unknown>).id === "string"
          ? (step as Record<string, unknown>).id
          : undefined)
        .filter((id): id is string => !!id)
        .sort()
      return `${type}:${operationId ?? "-"}:${ids.join(",") || "reply"}`
    }
    return `${type}:${operationId ?? "-"}`
  }

  public publish<K extends ServerEventName>(type: K, data?: ServerPayloadOf<K>): void {
    if (!isUiLabObservableType(type)) return
    const presentationData = redactLiveObservationPayload(data)
    const recordedAt = Date.now()
    const operationId = this.operationIdOf(presentationData)
    const requestId =
      presentationData && typeof presentationData === "object"
        ? (() => {
            const value = presentationData as Record<string, unknown>
            return typeof value.requestId === "string" ? value.requestId : undefined
          })()
        : undefined
    const lifecycle = this.lifecycleOf(type)
    uiFrameworkPipeline.publish({
      source: "live",
      category: type,
      role: type === "twinny-inference-progress" ||
        type === "twinny-on-reasoning" ||
        type === "twinny-tool-steps"
        ? "fragment"
        : type === "twinny-on-loading" ||
            type === "twinny-stop-generation" ||
            type === "twinny-on-completion"
          ? "lifecycle"
          : "notification",
      lifecycle: lifecycle === "start"
        ? "created"
        : lifecycle === "update"
          ? "updated"
          : lifecycle === "end"
            ? "completed"
            : lifecycle === "boundary"
              ? "boundary"
              : undefined,
      ...(operationId ? { operationId } : {}),
      ...(requestId ? { requestId } : {}),
      timestamp: recordedAt,
      payload: presentationData
    })
    const completePayload = this.completePayloadFor(type, operationId, presentationData)
    const unfilteredSequence = ++this._sequence
    this._unfilteredJournal.push({
      type,
      data: presentationData,
      observedAt: recordedAt,
      sequence: unfilteredSequence,
      count: 1,
      firstObservedAt: recordedAt,
      lastObservedAt: recordedAt,
      ...(operationId === undefined ? {} : { operationId }),
      coalescedKind: "single",
      retainedPayloadBytes: Buffer.byteLength(JSON.stringify(presentationData) ?? "null", "utf8"),
      updates: [{
        sequence: unfilteredSequence,
        observedAt: recordedAt,
        kind: "exact",
        payloadBytes: Buffer.byteLength(JSON.stringify(presentationData) ?? "null", "utf8")
      }]
    })
    if (this._unfilteredJournal.length > this._filterConfig.unfilteredLimit) {
      this._unfilteredJournal.shift()
    }
    this.recordReplayEvent(type, presentationData, recordedAt)

    const completeJson = JSON.stringify(completePayload)
    const journalKey = this.logicalKey(type, presentationData, operationId)
    const existingIndex = this._journal.findIndex((entry) =>
      this.logicalKey(entry.type, entry.data, entry.operationId) === journalKey
    )
    const existing = existingIndex >= 0 ? this._journal[existingIndex] : undefined
    const elapsed = existing ? recordedAt - existing.lastObservedAt : Infinity

    if (existing && elapsed <= this._filterConfig.exactDuplicateWindowMs) {
      const existingJson = JSON.stringify(existing.data)
      if (existingJson === completeJson) {
        existing.count++
        existing.lastObservedAt = recordedAt
        existing.observedAt = recordedAt
        existing.sequence = unfilteredSequence
        this.appendObservationUpdate(existing, unfilteredSequence, recordedAt, "exact", existing.data, completePayload)
        existing.data = completePayload
        existing.coalescedKind = "exact"
        this.notifyObservers(type, completePayload)
        this.evictJournal()
        return
      }
    }

    const cumulativeType =
      type === "twinny-on-reasoning" ||
      type === "twinny-on-completion" ||
      type === "twinny-inference-progress"
    if (
      existing &&
      elapsed <= this._filterConfig.cumulativeWindowMs &&
      cumulativeType
    ) {
      existing.count++
      existing.lastObservedAt = recordedAt
      existing.observedAt = recordedAt
      existing.sequence = unfilteredSequence
      const textChange = ["text", "content"].map((field) => this.textChange(existing.data, completePayload, field)).find((change) => !!change)
      const replacement = !!textChange && (() => {
        const before = existing.data as Record<string, unknown>
        const after = completePayload as Record<string, unknown>
        const beforeText = before[textChange!.field]
        const afterText = after[textChange!.field]
        return typeof beforeText === "string" && typeof afterText === "string" && !afterText.startsWith(beforeText)
      })()
      this.appendObservationUpdate(
        existing,
        unfilteredSequence,
        recordedAt,
        replacement ? "replacement" : "cumulative",
        existing.data,
        completePayload
      )
      existing.data = completePayload
      existing.coalescedKind = replacement ? "meaningful" : "cumulative"
      this.notifyObservers(type, completePayload)
      this.evictJournal()
      return
    }

    if (existing && elapsed <= this._filterConfig.cumulativeWindowMs && !this.isPriority(type)) {
      existing.count++
      existing.lastObservedAt = recordedAt
      existing.observedAt = recordedAt
      existing.sequence = unfilteredSequence
      this.appendObservationUpdate(existing, unfilteredSequence, recordedAt, "meaningful", existing.data, presentationData)
      existing.data = presentationData
      existing.coalescedKind = "meaningful"
      this.notifyObservers(type, presentationData)
      this.evictJournal()
      return
    }

    this._journal.push({
      type,
      data: presentationData,
      observedAt: recordedAt,
      sequence: unfilteredSequence,
      count: 1,
      firstObservedAt: recordedAt,
      lastObservedAt: recordedAt,
      ...(operationId === undefined ? {} : { operationId }),
      coalescedKind: "single",
      retainedPayloadBytes: Buffer.byteLength(JSON.stringify(presentationData) ?? "null", "utf8"),
      updates: [{
        sequence: unfilteredSequence,
        observedAt: recordedAt,
        kind: "exact",
        payloadBytes: Buffer.byteLength(JSON.stringify(presentationData) ?? "null", "utf8")
      }]
    })
    this.evictJournal()
    this.notifyObservers(type, presentationData)
  }

  private notifyObservers(type: ServerEventName, data: unknown): void {
    for (const observer of this._observers) {
      observer.emitObserved(type, data as never)
    }
  }

  public snapshot(): LiveObservationEntry[] {
    return this._journal.map((entry) => ({ ...entry }))
  }

  public clear(): void {
    this._journal.length = 0
    this._unfilteredJournal.length = 0
    this._completePayloadByKey.clear()
  }
}
