import { createRoot } from "react-dom/client"
import { useEffect, useMemo, useRef, useState } from "react"

import { EVENT_NAME, TODO_EVENT_NAME } from "../common/constants"
import { redactSecrets } from "../common/secret-shield"
import type {
  UiLabHistorySummary,
  UiLabObservationUpdate,
  UiLabReplayEvent,
  UiLabReplayFixture,
  UiLabImportRecordingResult,
  UiLabSyntheticScenarioSummary,
  UiLabSyntheticConfig,
  UiLabPresentationState
} from "../common/messaging/protocol"
import type { ChatCompletionMessage, Conversation } from "../common/types"
import { bridge, useServerEvent } from "./messaging"
import { Message } from "./message"
import "./i18n"

import styles from "./styles/lab.module.css"

interface Observation {
  id: number
  type: string
  summary: string
  at: number
  count: number
  firstAt: number
  lastAt: number
  operationId?: string
  coalescedKind: "single" | "exact" | "cumulative" | "meaningful"
  fullData: unknown
  retainedPayloadBytes: number
  updates: UiLabObservationUpdate[]
}

const summarize = (data: unknown): string => {
  if (data == null) return "event"
  if (typeof data === "string") return redactSecrets(data).slice(0, 500)
  if (typeof data === "object") {
    const value = data as Record<string, unknown>
    if (typeof value.text === "string") return redactSecrets(value.text).slice(0, 500)
    if (typeof value.content === "string") return redactSecrets(value.content).slice(0, 500)
    if (typeof value.progress === "object" && value.progress) {
      const progress = value.progress as Record<string, unknown>
      return typeof progress.label === "string" ? progress.label : "inference progress"
    }
    if (Array.isArray(value)) return `${value.length} items`
  }
  return redactSecrets(JSON.stringify(data)).slice(0, 500)
}

type LabMode = "live" | "history" | "replay" | "synthetic"
type ObservationDirection = "newest-first" | "oldest-first"

const OBSERVATION_DIRECTION_KEY = "moriarty.uiLab.observationDirection"
const MIN_PLAYBACK_SPEED = 0.001
const MAX_PLAYBACK_SPEED = 1024
const PLAYBACK_SPEED_DETENTS = [1, 4, 16, 32, 64]

const playbackSpeedPosition = (speed: number): number =>
  (Math.log10(Math.max(MIN_PLAYBACK_SPEED, Math.min(MAX_PLAYBACK_SPEED, speed))) -
    Math.log10(MIN_PLAYBACK_SPEED)) /
  (Math.log10(MAX_PLAYBACK_SPEED) - Math.log10(MIN_PLAYBACK_SPEED))

const playbackSpeedFromPosition = (position: number): number =>
  Math.max(
    MIN_PLAYBACK_SPEED,
    Math.min(
      MAX_PLAYBACK_SPEED,
      MIN_PLAYBACK_SPEED *
        Math.pow(MAX_PLAYBACK_SPEED / MIN_PLAYBACK_SPEED, Math.max(0, Math.min(1, position)))
    )
  )

const formatPlaybackSpeed = (speed: number): string =>
  speed >= 100
    ? `${Number(speed.toFixed(0))}x`
    : speed >= 1
      ? `${Number(speed.toFixed(3))}x`
      : `${Number(speed.toFixed(3))}x`

const payloadBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value) ?? "null").length

const formatPayloadBytes = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : bytes >= 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${bytes} B`

const eventOperationIdentity = (event: UiLabReplayEvent): string | undefined => {
  if (event.streamId) return event.streamId
  if (!event.data || typeof event.data !== "object") return undefined
  const value = event.data as Record<string, unknown>
  if (typeof value.operationId === "string") return value.operationId
  if (value.progress && typeof value.progress === "object") {
    const progress = value.progress as Record<string, unknown>
    if (typeof progress.operationId === "string") return progress.operationId
  }
  return undefined
}

const readObservationDirection = (): ObservationDirection => {
  try {
    return localStorage.getItem(OBSERVATION_DIRECTION_KEY) === "oldest-first"
      ? "oldest-first"
      : "newest-first"
  } catch {
    return "newest-first"
  }
}

const orderedObservations = <T,>(items: T[], direction: ObservationDirection): T[] =>
  direction === "newest-first" ? [...items].reverse() : [...items]

const replayProjection = (events: UiLabReplayEvent[], endIndex: number) => {
  const cumulative = new Map<string, string>()
  const patchState = new Map<string, unknown>()
  const projected: UiLabReplayEvent[] = []
  const messages: ChatCompletionMessage[] = []

  for (const event of events.slice(0, endIndex + 1)) {
    let data = event.data
    if (event.patch && data && typeof data === "object") {
      data = { ...(data as Record<string, unknown>) }
    }
    if (event.textChange) {
      for (const field of ["text", "content"]) {
        const key = `${event.type}:${field}`
        const base = cumulative.get(key) ?? ""
        const change = event.textChange
        if (change.field === field) {
          if (event.replacement) {
            cumulative.set(key, typeof event.data === "object" && event.data
              ? String((event.data as Record<string, unknown>)[field] ?? "")
              : base)
          } else {
            cumulative.set(
              key,
              base.slice(0, change.start) + change.inserted + base.slice(change.end)
            )
          }
        }
      }
      data = { ...(typeof data === "object" ? data as Record<string, unknown> : {}) }
      if (event.textChange.field === "text") (data as Record<string, unknown>).text =
        cumulative.get(`${event.type}:text`) ?? ""
      if (event.textChange.field === "content") (data as Record<string, unknown>).content =
        cumulative.get(`${event.type}:content`) ?? ""
    } else if (event.patch && data && typeof data === "object") {
      const previous = patchState.get(event.type) && typeof patchState.get(event.type) === "object"
        ? patchState.get(event.type) as Record<string, unknown>
        : {}
      const next = { ...previous, ...event.patch }
      patchState.set(event.type, next)
      data = next
    }
    if (data && typeof data === "object") {
      const copy = { ...(data as Record<string, unknown>) }
      for (const field of ["text", "content"]) {
        if (typeof copy[field] !== "string") continue
        const nextText = copy[field] as string
        const key = `${event.type}:${field}`
        if (event.recordingKind === "delta") {
          cumulative.set(key, (cumulative.get(key) ?? "") + nextText)
        } else {
          cumulative.set(key, nextText)
        }
        copy[field] = cumulative.get(key)
      }
      data = copy
    }
    projected.push({ ...event, data })

    if (event.type === EVENT_NAME.twinnyOnCompletion && data) {
      const incoming = data as ChatCompletionMessage
      let index = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "assistant") {
          index = i
          break
        }
      }
      if (index >= 0) messages[index] = incoming
      else messages.push(incoming)
    }
    if (event.type === EVENT_NAME.twinnyAddMessage && data) {
      messages.push(data as ChatCompletionMessage)
    }
  }
  return { projected, messages }
}

export const UiLab = () => {
  const [mode, setMode] = useState<LabMode>("live")
  const modeRef = useRef<LabMode>("live")
  const [observations, setObservations] = useState<Observation[]>([])
  const [unfilteredObservations, setUnfilteredObservations] = useState<Observation[]>([])
  const [observationFilter, setObservationFilter] = useState<"filtered" | "unfiltered">("filtered")
  const [coalesceWindowMs, setCoalesceWindowMs] = useState(250)
  const [observationDirection, setObservationDirection] =
    useState<ObservationDirection>(readObservationDirection)
  const liveEventsRef = useRef<HTMLElement | null>(null)
  const followingNewestRef = useRef(true)
  const [followingNewest, setFollowingNewest] = useState(true)
  const [observationMetrics, setObservationMetrics] = useState<{
    filteredEntries: number
    unfilteredEntries: number
    replayEvents: number
    filteredPayloadBytes: number
    unfilteredPayloadBytes: number
    replayPayloadBytes: number
    estimatedHeapBytes?: number
  }>()
  const [expandedObservations, setExpandedObservations] = useState<Set<number>>(new Set())
  const [history, setHistory] = useState<UiLabHistorySummary[]>([])
  const [selectedHistory, setSelectedHistory] = useState<Conversation>()
  const [replayFixtures, setReplayFixtures] = useState<Array<Omit<UiLabReplayFixture, "events">>>([])
  const [replayFixture, setReplayFixture] = useState<UiLabReplayFixture>()
  const [replayIndex, setReplayIndex] = useState(0)
  const [replayPaused, setReplayPaused] = useState(true)
  const [replaySpeed, setReplaySpeed] = useState(1)
  const [playbackMode, setPlaybackMode] = useState<"timing" | "maximum">("timing")
  const [largestPayloadsFirst, setLargestPayloadsFirst] = useState(false)
  const [expandedReplayEvents, setExpandedReplayEvents] = useState<Set<string>>(new Set())
  const [recordingNotice, setRecordingNotice] = useState("")
  const [hostPosition, setHostPosition] = useState<"panel" | "editor">("panel")
  const [syntheticScenarios, setSyntheticScenarios] = useState<UiLabSyntheticScenarioSummary[]>([])
  const [syntheticScenarioId, setSyntheticScenarioId] = useState("ordinary")
  const [syntheticConfig, setSyntheticConfig] = useState<UiLabSyntheticConfig>({
    seed: 5049,
    eventCount: 120,
    profile: "ordinary",
    payloadBytes: 4096,
    toolCount: 3,
    todoDepth: 4,
    nestedDepth: 5,
    largePayloadCount: 1,
    malformedJsonCount: 1,
    cumulativeUpdates: 8,
    repetitiveUpdates: 8
  })
  const [syntheticFixtures, setSyntheticFixtures] = useState<Array<Omit<UiLabReplayFixture, "events">>>([])

  useEffect(() => {
    modeRef.current = mode
  }, [mode])

  useEffect(() => {
    try {
      localStorage.setItem(OBSERVATION_DIRECTION_KEY, observationDirection)
    } catch {
      // Direction remains available for this mount if storage is unavailable.
    }
  }, [observationDirection])

  const observe = (type: string, data: unknown) => {
    if (modeRef.current !== "live") return
    const now = Date.now()
    setObservations((current) => {
      const operationId = typeof data === "object" && data
        ? ((data as Record<string, unknown>).operationId as string | undefined)
        : undefined
      const round = typeof data === "object" && data
        ? ((data as Record<string, unknown>).round as string | undefined)
        : undefined
      const key = `${type}:${operationId ?? "-"}:${round ?? "-"}`
      const existingIndex = current.findIndex((entry) =>
        `${entry.type}:${entry.operationId ?? "-"}:${typeof entry.fullData === "object" && entry.fullData ? ((entry.fullData as Record<string, unknown>).round as string | undefined) ?? "-" : "-"}` === key
      )
      const existing = existingIndex >= 0 ? current[existingIndex] : undefined
      const elapsed = existing ? now - existing.lastAt : Infinity
      if (existing && elapsed <= 1000 && JSON.stringify(existing.fullData) === JSON.stringify(data)) {
        const updated = {
          ...existing,
          count: existing.count + 1,
          at: now,
          lastAt: now,
          summary: summarize(data),
          fullData: data,
          coalescedKind: "exact" as const,
          retainedPayloadBytes: JSON.stringify(data).length,
          updates: [
            ...existing.updates,
            { sequence: existing.updates.length + 1, observedAt: now, kind: "exact" as const, payloadBytes: JSON.stringify(data).length }
          ].slice(-64)
        }
        const next = [...current]
        next[existingIndex] = updated
        return next
      }
      const cumulative = type === EVENT_NAME.twinnyOnReasoning ||
        type === EVENT_NAME.twinnyOnCompletion ||
        type === EVENT_NAME.twinnyInferenceProgress
      if (existing && elapsed <= 250 && cumulative) {
        const updated = {
          ...existing,
          count: existing.count + 1,
          at: now,
          lastAt: now,
          summary: summarize(data),
          fullData: data,
          coalescedKind: "cumulative" as const,
          retainedPayloadBytes: JSON.stringify(data).length,
          updates: [
            ...existing.updates,
            { sequence: existing.updates.length + 1, observedAt: now, kind: "cumulative" as const, payloadBytes: JSON.stringify(data).length }
          ].slice(-64)
        }
        const next = [...current]
        next[existingIndex] = updated
        return next
      }
      const meaningfulCoalescible =
        type === EVENT_NAME.twinnyToolSteps ||
        type === EVENT_NAME.twinnyReplySteps ||
        type === TODO_EVENT_NAME.changed
      if (existing && elapsed <= 250 && meaningfulCoalescible) {
        const updated = {
          ...existing,
          count: existing.count + 1,
          at: now,
          lastAt: now,
          summary: summarize(data),
          fullData: data,
          coalescedKind: "meaningful" as const,
          retainedPayloadBytes: JSON.stringify(data).length,
          updates: [
            ...existing.updates,
            { sequence: existing.updates.length + 1, observedAt: now, kind: "meaningful" as const, payloadBytes: JSON.stringify(data).length }
          ].slice(-64)
        }
        const next = [...current]
        next[existingIndex] = updated
        return next
      }
      return [
        ...current.slice(-199),
        {
          id: Date.now() + Math.random(),
          type,
          summary: summarize(data),
          at: now,
          count: 1,
          firstAt: now,
          lastAt: now,
          operationId,
          coalescedKind: "single" as const,
          fullData: data,
          retainedPayloadBytes: JSON.stringify(data).length,
          updates: [{
            sequence: 0,
            observedAt: now,
            kind: "exact",
            payloadBytes: JSON.stringify(data).length
          }]
        }
      ]
    })
    setUnfilteredObservations((current) => [
      ...current.slice(-1999),
      {
        id: Date.now() + Math.random(),
        type,
        summary: summarize(data),
        at: now,
        count: 1,
        firstAt: now,
        lastAt: now,
        coalescedKind: "single",
        fullData: data,
        retainedPayloadBytes: JSON.stringify(data).length,
        updates: [{
          sequence: 0,
          observedAt: now,
          kind: "exact",
          payloadBytes: JSON.stringify(data).length
        }]
      }
    ])
  }

  useServerEvent(EVENT_NAME.twinnyAddMessage, (data) => observe(EVENT_NAME.twinnyAddMessage, data))
  useServerEvent(EVENT_NAME.twinnyOnCompletion, (data) => observe(EVENT_NAME.twinnyOnCompletion, data))
  useServerEvent(EVENT_NAME.twinnyOnLoading, (data) => observe(EVENT_NAME.twinnyOnLoading, data))
  useServerEvent(EVENT_NAME.twinnyInferenceProgress, (data) => observe(EVENT_NAME.twinnyInferenceProgress, data))
  useServerEvent(EVENT_NAME.twinnyOnReasoning, (data) => observe(EVENT_NAME.twinnyOnReasoning, data))
  useServerEvent(EVENT_NAME.twinnyStopGeneration, (data) => observe(EVENT_NAME.twinnyStopGeneration, data))
  useServerEvent(EVENT_NAME.twinnyToolSteps, (data) => observe(EVENT_NAME.twinnyToolSteps, data))
  useServerEvent(EVENT_NAME.twinnyReplySteps, (data) => observe(EVENT_NAME.twinnyReplySteps, data))
  useServerEvent(TODO_EVENT_NAME.changed, (data) => observe(TODO_EVENT_NAME.changed, data))

  useEffect(() => {
    document.title = `Moriarty UI Lab - ${mode.toUpperCase()}`
  }, [mode])

  useEffect(() => {
    let cancelled = false
    bridge
      .request(EVENT_NAME.twinnyUiLabReady)
      .then((entries) => {
        if (cancelled) return
        setObservations(entries.map((entry) => ({
          id: entry.sequence,
          type: entry.type,
          summary: summarize(entry.data),
          at: entry.observedAt,
          count: entry.count,
          firstAt: entry.firstObservedAt,
          lastAt: entry.lastObservedAt,
          operationId: entry.operationId,
          coalescedKind: entry.coalescedKind,
          fullData: entry.data,
          retainedPayloadBytes: entry.retainedPayloadBytes,
          updates: entry.updates
        })))
      })
      .catch(() => undefined)
    bridge
      .request(EVENT_NAME.twinnyUiLabGetUnfiltered)
      .then((entries) => {
        if (cancelled) return
        setUnfilteredObservations(entries.map((entry) => ({
          id: entry.sequence,
          type: entry.type,
          summary: summarize(entry.data),
          at: entry.observedAt,
          count: entry.count,
          firstAt: entry.firstObservedAt,
          lastAt: entry.lastObservedAt,
          operationId: entry.operationId,
          coalescedKind: entry.coalescedKind,
          fullData: entry.data,
          retainedPayloadBytes: entry.retainedPayloadBytes,
          updates: entry.updates
        })))
      })
      .catch(() => undefined)
    bridge
      .request(EVENT_NAME.twinnyUiLabGetHistory)
      .then((entries) => !cancelled && setHistory(entries))
      .catch(() => undefined)
    bridge
      .request(EVENT_NAME.twinnyUiLabGetReplayFixtures)
      .then((entries) => !cancelled && setReplayFixtures(entries))
      .catch(() => undefined)
    bridge
      .request(EVENT_NAME.twinnyUiLabGetSyntheticScenarios)
      .then((entries) => !cancelled && setSyntheticScenarios(entries))
      .catch(() => undefined)
    bridge
      .request(EVENT_NAME.twinnyUiLabGetSyntheticFixtures)
      .then((entries) => !cancelled && setSyntheticFixtures(entries))
      .catch(() => undefined)
    bridge
      .request(EVENT_NAME.twinnyUiLabGetPosition)
      .then((position) => !cancelled && setHostPosition(position))
      .catch(() => undefined)
    bridge
      .request(EVENT_NAME.twinnyUiLabGetPresentationState)
      .then((state: UiLabPresentationState) => {
        if (cancelled) return
        if (state.mode) setMode(state.mode)
        if (typeof state.replayIndex === "number") setReplayIndex(state.replayIndex)
        if (typeof state.replayPaused === "boolean") setReplayPaused(state.replayPaused)
        if (typeof state.replaySpeed === "number") setReplaySpeed(state.replaySpeed)
        if (state.playbackMode) setPlaybackMode(state.playbackMode)
        if (state.observationDirection) setObservationDirection(state.observationDirection)
        if (state.observationFilter) setObservationFilter(state.observationFilter)
        if (typeof state.coalesceWindowMs === "number") setCoalesceWindowMs(state.coalesceWindowMs)
        if (typeof state.largestPayloadsFirst === "boolean") setLargestPayloadsFirst(state.largestPayloadsFirst)
        if (state.expandedReplayEventIds) setExpandedReplayEvents(new Set(state.expandedReplayEventIds))
        if (state.syntheticScenarioId) setSyntheticScenarioId(state.syntheticScenarioId)
        if (state.syntheticConfig) setSyntheticConfig(state.syntheticConfig)
        if (state.replayFixtureId) {
          void bridge
            .request(EVENT_NAME.twinnyUiLabGetSyntheticFixture, state.replayFixtureId)
            .then((fixture) => {
              if (!cancelled && fixture) setReplayFixture(fixture)
            })
            .catch(() => undefined)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const state: UiLabPresentationState = {
      mode,
      replayFixtureId: replayFixture?.id,
      replayIndex,
      replayPaused,
      replaySpeed,
      playbackMode,
      observationDirection,
      observationFilter,
      coalesceWindowMs,
      largestPayloadsFirst,
      expandedReplayEventIds: [...expandedReplayEvents],
      syntheticScenarioId,
      syntheticConfig
    }
    try {
      localStorage.setItem("moriarty.uiLab.presentationStateV1", JSON.stringify(state))
    } catch {
      // Host global state remains authoritative if localStorage is unavailable.
    }
    void bridge.request(EVENT_NAME.twinnyUiLabSetPresentationState, state)
  }, [
    mode,
    replayFixture,
    replayIndex,
    replayPaused,
    replaySpeed,
    playbackMode,
    observationDirection,
    observationFilter,
    coalesceWindowMs,
    largestPayloadsFirst,
    expandedReplayEvents,
    syntheticScenarioId,
    syntheticConfig
  ])

  useEffect(() => {
    let cancelled = false
    const refresh = () => {
      bridge
        .request(EVENT_NAME.twinnyUiLabGetObservationMetrics)
        .then((metrics) => !cancelled && setObservationMetrics(metrics))
        .catch(() => undefined)
    }
    refresh()
    const timer = setInterval(refresh, 2000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMode("live")
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  useEffect(() => {
    if (mode !== "replay" || replayPaused || !followingNewestRef.current) return
    const element = liveEventsRef.current
    if (element) {
      requestAnimationFrame(() => {
        element.scrollTo({
          top: observationDirection === "newest-first" ? 0 : element.scrollHeight,
          behavior: "smooth"
        })
      })
    }
  }, [replayIndex, mode, replayPaused, observationDirection])

  useEffect(() => {
    if (!followingNewestRef.current) return
    const element = liveEventsRef.current
    if (element) {
      requestAnimationFrame(() => {
        element.scrollTo({
          top: observationDirection === "newest-first" ? 0 : element.scrollHeight,
          behavior: "smooth"
        })
      })
    }
  }, [observations, unfilteredObservations, observationFilter, observationDirection])

  const openHistory = async (id: string) => {
    const conversation = await bridge.request(EVENT_NAME.twinnyUiLabGetHistoryConversation, id)
    setSelectedHistory(conversation)
  }

  const openReplay = async (id: string) => {
    const fixture = await bridge.request(EVENT_NAME.twinnyUiLabGetReplayFixture, id)
    setReplayFixture(fixture)
    setReplayIndex(0)
    setReplayPaused(true)
  }

  const generateSynthetic = async () => {
    setRecordingNotice("Generating deterministic synthetic workload...")
    const result = await bridge.request(EVENT_NAME.twinnyUiLabGenerateSynthetic, syntheticConfig)
    if (!result?.fixture) return
    setReplayFixture(result.fixture)
    setReplayIndex(0)
    setReplayPaused(true)
    setSyntheticFixtures((fixtures) => [
      ...fixtures.filter((fixture) => fixture.id !== result.fixture.id),
      {
        id: result.fixture.id,
        title: result.fixture.title,
        source: "synthetic",
        createdAt: result.fixture.createdAt,
        timingFidelity: result.fixture.timingFidelity,
        rawPayloadFidelity: result.fixture.rawPayloadFidelity
      }
    ])
    setRecordingNotice(
      `Generated ${result.measured.eventCount} events / ${result.measured.payloadBytes} payload bytes in ${result.generationMs} ms.`
    )
  }

  const openSynthetic = async (id: string) => {
    const fixture = await bridge.request(EVENT_NAME.twinnyUiLabGetSyntheticFixture, id)
    setReplayFixture(fixture)
    setReplayIndex(0)
    setReplayPaused(true)
  }

  const clearSynthetic = async () => {
    await bridge.request(EVENT_NAME.twinnyUiLabClearSynthetic)
    setSyntheticFixtures([])
    setReplayFixture(undefined)
    setReplayIndex(0)
    setReplayPaused(true)
    setRecordingNotice("Synthetic state cleared; live and historical state unchanged.")
  }

  const exportRecording = async () => {
    setRecordingNotice("Exporting retained recording...")
    try {
      await bridge.request(EVENT_NAME.twinnyUiLabExportRecording)
      setRecordingNotice("Recording export complete")
    } catch (error) {
      setRecordingNotice(error instanceof Error ? `Export failed: ${error.message}` : "Recording export failed")
    }
  }

  const copyRecording = async () => {
    setRecordingNotice("Copying retained recording...")
    try {
      const result = await bridge.request(EVENT_NAME.twinnyUiLabCopyRecording)
      setRecordingNotice(result.copied
        ? `Copied ${result.eventCount} retained recording events to the clipboard`
        : `Clipboard copy failed: ${result.error ?? "unknown error"}`)
    } catch (error) {
      setRecordingNotice(error instanceof Error ? `Clipboard copy failed: ${error.message}` : "Clipboard copy failed")
    }
  }

  const importRecording = async () => {
    setRecordingNotice("Importing recording...")
    try {
      const result = await bridge.request(
        EVENT_NAME.twinnyUiLabImportRecording,
        undefined,
        { timeoutMs: 300_000 }
      ) as UiLabImportRecordingResult
      if (result.imported) {
        const importedFixture = result.fixture
        if (result.fixture) {
          setReplayFixture(result.fixture)
        } else if (result.fixtureId) {
          const fixture = await bridge.request(EVENT_NAME.twinnyUiLabGetReplayFixture, result.fixtureId)
          setReplayFixture(fixture)
        }
        if (result.fixture?.source === "synthetic") {
          const syntheticFixture = importedFixture
          if (syntheticFixture) {
          setSyntheticFixtures((fixtures) => [
            ...fixtures.filter((fixture) => fixture.id !== syntheticFixture.id),
            {
              id: syntheticFixture.id,
              title: syntheticFixture.title,
              source: "synthetic",
              createdAt: syntheticFixture.createdAt,
              timingFidelity: syntheticFixture.timingFidelity,
              rawPayloadFidelity: syntheticFixture.rawPayloadFidelity,
              syntheticGeneration: syntheticFixture.syntheticGeneration
            }
          ])
          }
          setMode("synthetic")
          setRecordingNotice("Imported synthetic recording - isolated and read only")
        } else {
          const ordinaryFixture = importedFixture
          setReplayFixtures((fixtures) =>
            ordinaryFixture
              ? [
                  ...fixtures.filter((fixture) => fixture.id !== ordinaryFixture.id),
                  {
                    id: ordinaryFixture.id,
                    title: ordinaryFixture.title,
                    source: ordinaryFixture.source,
                    createdAt: ordinaryFixture.createdAt,
                    timingFidelity: ordinaryFixture.timingFidelity,
                    rawPayloadFidelity: ordinaryFixture.rawPayloadFidelity
                  }
                ]
              : fixtures
          )
          setMode("replay")
          setRecordingNotice("Imported recording - read only")
        }
        setReplayIndex(0)
        setReplayPaused(true)
      } else {
        const diagnostics = result.diagnostics?.length
          ? ` Diagnostics: ${result.diagnostics.join(" | ")}`
          : ""
        setRecordingNotice(result.error ? `Import failed: ${result.error}.${diagnostics}` : `Import cancelled.${diagnostics}`)
      }
    } catch (error) {
      setRecordingNotice(error instanceof Error ? `Import failed: ${error.message}` : "Import failed")
    }
  }

  const replayProjectionValue = useMemo(
    () => replayFixture ? replayProjection(replayFixture.events, replayIndex) : { projected: [], messages: [] },
    [replayFixture, replayIndex]
  )

  useEffect(() => {
    if ((mode !== "replay" && mode !== "synthetic") || replayPaused || !replayFixture) return
    if (replayIndex >= replayFixture.events.length - 1) {
      setReplayPaused(true)
      return
    }
    if (playbackMode === "maximum") {
      const timer = setTimeout(
        () => setReplayIndex((index) => Math.min(index + 1, replayFixture.events.length - 1)),
        0
      )
      return () => clearTimeout(timer)
    }
    const current = replayFixture.events[replayIndex]
    const next = replayFixture.events[replayIndex + 1]
    const delay = replayFixture.timingFidelity === "recorded"
      ? Math.max(1, (next.recordedAt - current.recordedAt) / replaySpeed)
      : Math.max(1, 250 / replaySpeed)
    const timer = setTimeout(() => setReplayIndex((index) => Math.min(index + 1, replayFixture.events.length - 1)), delay)
    return () => clearTimeout(timer)
  }, [mode, replayPaused, replayFixture, replayIndex, replaySpeed, playbackMode])

  const modeClass = mode === "replay"
    ? styles.replay
    : mode === "synthetic"
      ? styles.synthetic
      : mode === "history"
        ? styles.history
        : ""
  const modeLabel = mode === "replay"
    ? "REPLAY - READ ONLY"
    : mode === "synthetic"
      ? "SYNTHETIC MODE - ISOLATED"
    : mode === "history"
      ? "HISTORY - READ ONLY"
      : "LIVE - READ ONLY"

  return (
    <main className={`${styles.lab} ${modeClass}`}>
      <header className={styles.header}>
        <div>
          <div className={styles.mode}>{modeLabel}</div>
          <h1>Moriarty UI Lab</h1>
        </div>
        <nav className={styles.modes} aria-label="UI Lab source mode">
          <button type="button" onClick={() => setMode("live")}>Live</button>
          <button type="button" onClick={() => setMode("history")}>History</button>
          <button type="button" onClick={() => setMode("replay")}>Replay</button>
          <button type="button" onClick={() => setMode("synthetic")}>Synthetic</button>
          <button
            type="button"
            className={styles.moveButton}
            title={hostPosition === "panel" ? "Move Agent Bench to an editor tab" : "Move Agent Bench to the lower panel"}
            aria-label={hostPosition === "panel" ? "Move to Editor" : "Move to Panel"}
            onClick={async () => {
              const next = hostPosition === "panel" ? "editor" : "panel"
              try {
                const confirmed = await bridge.request(EVENT_NAME.twinnyUiLabSetPosition, next)
                setHostPosition(confirmed)
              } catch {
                const confirmed = await bridge.request(EVENT_NAME.twinnyUiLabGetPosition)
                setHostPosition(confirmed)
              }
            }}
          >
            <span aria-hidden="true">{hostPosition === "panel" ? "⇱" : "⇲"}</span>
            {hostPosition === "panel" ? " Move to Editor" : " Move to Panel"}
          </button>
        </nav>
      </header>
      {mode === "live" && (
        <>
          <section className={styles.notice}>
            This panel is observational. It does not send chat, tool, approval, conversation or terminal commands.
          </section>
          <div className={styles.filterControls}>
            <button type="button" onClick={() => setObservationFilter("filtered")}>
              Filtered
            </button>
            <button type="button" onClick={() => setObservationFilter("unfiltered")}>
              Unfiltered
            </button>
            <label>
              Coalesce
              <select
                value={coalesceWindowMs}
                onChange={(event) => {
                  const next = Number(event.target.value)
                  setCoalesceWindowMs(next)
                  void bridge.request(EVENT_NAME.twinnyUiLabSetObservationFilter, {
                    cumulativeWindowMs: next,
                    exactDuplicateWindowMs: Math.max(next * 4, 1000)
                  })
                }}
              >
                <option value={100}>100 ms</option>
                <option value={250}>250 ms</option>
                <option value={500}>500 ms</option>
                <option value={1000}>1 s</option>
              </select>
            </label>
            <button
              type="button"
              onClick={() => {
                const element = liveEventsRef.current
                if (!element) return
                element.scrollTo({
                  top: observationDirection === "newest-first"
                    ? element.scrollHeight
                    : 0,
                  behavior: "smooth"
                })
                followingNewestRef.current =
                  observationDirection === "newest-first" ? false : false
                setFollowingNewest(false)
              }}
            >
              Jump to Oldest
            </button>
            <button
              type="button"
              onClick={() => {
                if (liveEventsRef.current) {
                  liveEventsRef.current.scrollTo({
                    top: observationDirection === "newest-first"
                      ? 0
                      : liveEventsRef.current.scrollHeight,
                    behavior: "smooth"
                  })
                  followingNewestRef.current = true
                  setFollowingNewest(true)
                }
              }}
            >
              Jump to Newest
            </button>
            <button
              type="button"
              aria-label="Toggle observation direction"
              aria-pressed={observationDirection === "oldest-first"}
              onClick={() =>
                setObservationDirection((direction) =>
                  direction === "newest-first" ? "oldest-first" : "newest-first"
                )
              }
            >
              {observationDirection === "newest-first"
                ? "Newest first ↓"
                : "Oldest first ↑"}
            </button>
          </div>
          {observationMetrics && (
            <section className={styles.fidelity}>
              Filtered {observationMetrics.filteredEntries}; unfiltered {observationMetrics.unfilteredEntries}; replay {observationMetrics.replayEvents}.
              {" "}Retained {observationMetrics.filteredPayloadBytes + observationMetrics.unfilteredPayloadBytes + observationMetrics.replayPayloadBytes} bytes;
              {" "}process heap {observationMetrics.estimatedHeapBytes ? `${Math.round(observationMetrics.estimatedHeapBytes / 1024)} KB` : "unmeasured"}.
            </section>
          )}
          <section
            ref={liveEventsRef}
            className={`${styles.events} ${styles.liveEvents}`}
            aria-label="Live host observations"
            onScroll={(event) => {
              const element = event.currentTarget
              const following = observationDirection === "newest-first"
                ? element.scrollTop < 24
                : element.scrollHeight - element.scrollTop - element.clientHeight < 24
              followingNewestRef.current = following
              setFollowingNewest(following)
            }}
          >
            {(observationFilter === "filtered" ? observations : unfilteredObservations).length === 0 ? (
              <div className={styles.empty}>Waiting for production host events.</div>
            ) : orderedObservations(
              observationFilter === "filtered" ? observations : unfilteredObservations,
              observationDirection
            ).map((observation) => (
              <article className={styles.event} key={observation.id} onClick={() => {
                setExpandedObservations((current) => {
                  const next = new Set(current)
                  if (next.has(observation.id)) next.delete(observation.id)
                  else next.add(observation.id)
                  return next
                })
              }}>
                <time>{new Date(observation.at).toLocaleTimeString()}</time>
                <code>{observation.type}</code>
                <pre>{observation.summary}</pre>
                {observation.count > 1 && (
                  <small>
                    {observation.count} updates · {observation.coalescedKind}
                    {observation.operationId ? ` · operation ${observation.operationId}` : ""}
                    {" · "}first {new Date(observation.firstAt).toLocaleTimeString()}
                    {" · "}last {new Date(observation.lastAt).toLocaleTimeString()}
                  </small>
                )}
                {expandedObservations.has(observation.id) && (
                  <>
                    <small>
                      Retained payload: {observation.retainedPayloadBytes} bytes · {observation.updates.length} recorded update summaries
                    </small>
                    <pre className={styles.expandedPayload}>
                      {redactSecrets(JSON.stringify({
                        current: observation.fullData,
                        updates: observation.updates
                      }, null, 2))}
                    </pre>
                  </>
                )}
              </article>
            ))}
          </section>
        </>
      )}
      {mode === "history" && (
        <>
          <section className={styles.notice}>Historical inspection only. Selecting or viewing a conversation cannot execute or save live operations.</section>
          <div className={styles.filterControls}>
            <button
              type="button"
              aria-label="Toggle observation direction"
              aria-pressed={observationDirection === "oldest-first"}
              onClick={() =>
                setObservationDirection((direction) =>
                  direction === "newest-first" ? "oldest-first" : "newest-first"
                )
              }
            >
              {observationDirection === "newest-first"
                ? "Newest first ↓"
                : "Oldest first ↑"}
            </button>
          </div>
          <div className={styles.sourceGrid}>
            <aside className={styles.sourceList}>
              {history.map((item) => (
                <button type="button" key={item.id} onClick={() => void openHistory(item.id)}>
                  <strong>{item.title}</strong>
                  <span>{item.messageCount} messages</span>
                </button>
              ))}
              {!history.length && <div className={styles.empty}>No stored conversations.</div>}
            </aside>
            <section className={styles.productionReadout}>
              {selectedHistory &&
                orderedObservations(selectedHistory.messages, observationDirection).map((message, index) => (
                <Message
                  key={(message.id as string | undefined) ?? `${selectedHistory.id}-${index}`}
                  message={message}
                  index={index}
                  isAssistant={message.role === "assistant"}
                  messages={selectedHistory.messages}
                />
              ))}
              {!selectedHistory && <div className={styles.empty}>Select a conversation.</div>}
            </section>
          </div>
        </>
      )}
      {mode === "synthetic" && (
        <>
          <section className={styles.syntheticNotice}>
            Synthetic Mode is isolated. Generated events cannot infer, execute tools or commands, mutate files or conversations, approve actions, or notify the desktop.
          </section>
          <div className={styles.syntheticControls}>
            <label>
              Scenario
              <select
                value={syntheticScenarioId}
                onChange={(event) => {
                  const id = event.target.value
                  setSyntheticScenarioId(id)
                  const scenario = syntheticScenarios.find((entry) => entry.id === id)
                  if (scenario) setSyntheticConfig({ ...scenario.defaults })
                }}
              >
                {syntheticScenarios.map((scenario) => (
                  <option key={scenario.id} value={scenario.id}>{scenario.title}</option>
                ))}
              </select>
            </label>
            <label>Seed<input type="number" value={syntheticConfig.seed} onChange={(event) => setSyntheticConfig((config) => ({ ...config, seed: Number(event.target.value) }))} /></label>
            <label>Events<input type="number" min={1} max={10000} value={syntheticConfig.eventCount} onChange={(event) => setSyntheticConfig((config) => ({ ...config, eventCount: Number(event.target.value) }))} /></label>
            <label>Payload bytes<input type="number" min={128} max={2097152} value={syntheticConfig.payloadBytes} onChange={(event) => setSyntheticConfig((config) => ({ ...config, payloadBytes: Number(event.target.value) }))} /></label>
            <label>Tools<input type="number" min={0} max={500} value={syntheticConfig.toolCount} onChange={(event) => setSyntheticConfig((config) => ({ ...config, toolCount: Number(event.target.value) }))} /></label>
            <label>TODO depth<input type="number" min={1} max={8} value={syntheticConfig.todoDepth} onChange={(event) => setSyntheticConfig((config) => ({ ...config, todoDepth: Number(event.target.value) }))} /></label>
            <label>Nested depth<input type="number" min={1} max={12} value={syntheticConfig.nestedDepth} onChange={(event) => setSyntheticConfig((config) => ({ ...config, nestedDepth: Number(event.target.value) }))} /></label>
            <label>Large payloads<input type="number" min={0} max={10} value={syntheticConfig.largePayloadCount} onChange={(event) => setSyntheticConfig((config) => ({ ...config, largePayloadCount: Number(event.target.value) }))} /></label>
            <label>Malformed JSON<input type="number" min={0} max={100} value={syntheticConfig.malformedJsonCount} onChange={(event) => setSyntheticConfig((config) => ({ ...config, malformedJsonCount: Number(event.target.value) }))} /></label>
            <label>Cumulative updates<input type="number" min={0} max={10000} value={syntheticConfig.cumulativeUpdates} onChange={(event) => setSyntheticConfig((config) => ({ ...config, cumulativeUpdates: Number(event.target.value) }))} /></label>
            <label>Repetitive updates<input type="number" min={0} max={10000} value={syntheticConfig.repetitiveUpdates} onChange={(event) => setSyntheticConfig((config) => ({ ...config, repetitiveUpdates: Number(event.target.value) }))} /></label>
            <button type="button" onClick={() => void generateSynthetic()}>Generate</button>
            <button type="button" onClick={() => void clearSynthetic()}>Clear Synthetic State</button>
          </div>
          <select value={replayFixture?.id ?? ""} onChange={(event) => void openSynthetic(event.target.value)}>
            <option value="">Select synthetic workload</option>
            {syntheticFixtures.map((fixture) => (
              <option key={fixture.id} value={fixture.id}>{fixture.title}</option>
            ))}
          </select>
          <div className={styles.syntheticActions}>
            <button type="button" onClick={() => void importRecording()}>Import Synthetic Recording</button>
            <button
              type="button"
              disabled={!replayFixture || replayFixture.source !== "synthetic"}
              onClick={async () => {
                if (!replayFixture) return
                const result = await bridge.request(EVENT_NAME.twinnyUiLabExportSynthetic, replayFixture.id)
                setRecordingNotice(result.exported ? "Synthetic recording exported." : result.error ?? "Synthetic export cancelled.")
              }}
            >
              Export Synthetic Recording
            </button>
            <button
              type="button"
              disabled={!replayFixture || replayFixture.source !== "synthetic"}
              onClick={async () => {
                if (!replayFixture) return
                const result = await bridge.request(EVENT_NAME.twinnyUiLabCopySynthetic, replayFixture.id)
                setRecordingNotice(result.copied ? `Copied ${result.eventCount} synthetic events.` : result.error ?? "Synthetic copy cancelled.")
              }}
            >
              Copy Synthetic Recording
            </button>
          </div>
        </>
      )}
      {(mode === "replay" || mode === "synthetic") && (
        <>
          <section className={styles.replayNotice}>
            {mode === "synthetic"
              ? "Synthetic replay is read-only. Synthetic effects never dispatch approvals, tools, files, terminals or live inference."
              : "Replay is read-only. Recorded effects never dispatch approvals, tools, files, terminals or live inference."}
          </section>
          <div className={styles.replayControls}>
            {mode === "replay" && (
              <>
                <button type="button" onClick={() => void exportRecording()}>Export Recording</button>
                <button type="button" onClick={() => void copyRecording()} title="Copy the complete recording JSON to the clipboard">📋 Copy Recording</button>
                <button type="button" onClick={() => void importRecording()}>Import Recording</button>
                <select value={replayFixture?.id ?? ""} onChange={(event) => void openReplay(event.target.value)}>
                  <option value="">Select recorded fixture</option>
                  {replayFixtures.map((fixture) => (
                    <option key={fixture.id} value={fixture.id}>{fixture.title}</option>
                  ))}
                </select>
              </>
            )}
            <button type="button" disabled={!replayFixture} onClick={() => setReplayIndex(0)}>Reset</button>
            <button type="button" disabled={!replayFixture} onClick={() => setReplayPaused((paused) => !paused)}>
              {replayPaused ? "Play" : "Pause"}
            </button>
            <button type="button" disabled={!replayFixture} onClick={() => setReplayIndex((index) => Math.min(index + 1, (replayFixture?.events.length ?? 1) - 1))}>Step</button>
            <button
              type="button"
              disabled={!replayFixture}
              aria-pressed={playbackMode === "timing"}
              onClick={() => setPlaybackMode("timing")}
            >
              Recorded Timing
            </button>
            <button
              type="button"
              disabled={!replayFixture}
              aria-pressed={playbackMode === "maximum"}
              onClick={() => setPlaybackMode("maximum")}
            >
              Maximum Throughput
            </button>
            <label className={styles.playbackSpeed}>
              Playback
              <input
                type="range"
                min={0}
                max={1}
                step={0.001}
                value={playbackSpeedPosition(replaySpeed)}
                aria-label="Playback speed"
                aria-valuetext={playbackMode === "maximum" ? "Maximum throughput" : formatPlaybackSpeed(replaySpeed)}
                disabled={playbackMode === "maximum"}
                list="playback-speed-detents"
                onChange={(event) => setReplaySpeed(playbackSpeedFromPosition(Number(event.target.value)))}
              />
              <datalist id="playback-speed-detents">
                {PLAYBACK_SPEED_DETENTS.map((speed) => (
                  <option key={speed} value={playbackSpeedPosition(speed)} label={`${speed}x`} />
                ))}
              </datalist>
              <output>{playbackMode === "maximum" ? "Maximum" : formatPlaybackSpeed(replaySpeed)}</output>
              <span className={styles.speedDetents} aria-label="Playback speed detents">
                <button
                  type="button"
                  className={styles.rangeEndpoint}
                  disabled={playbackMode === "maximum"}
                  onClick={() => setReplaySpeed(MIN_PLAYBACK_SPEED)}
                >
                  0.001x
                </button>
                {PLAYBACK_SPEED_DETENTS.map((speed) => (
                  <button
                    type="button"
                    key={speed}
                    className={Math.abs(replaySpeed - speed) < 0.001 ? styles.activeDetent : undefined}
                    style={{ left: `${playbackSpeedPosition(speed) * 100}%` }}
                    disabled={playbackMode === "maximum"}
                    onClick={() => setReplaySpeed(speed)}
                  >
                    {speed}x
                  </button>
                ))}
                <button
                  type="button"
                  className={styles.rangeEndpoint}
                  disabled={playbackMode === "maximum"}
                  onClick={() => setReplaySpeed(MAX_PLAYBACK_SPEED)}
                >
                  1024x
                </button>
              </span>
            </label>
            <button
              type="button"
              aria-label="Toggle observation direction"
              aria-pressed={observationDirection === "oldest-first"}
              onClick={() =>
                setObservationDirection((direction) =>
                  direction === "newest-first" ? "oldest-first" : "newest-first"
                )
              }
            >
              {observationDirection === "newest-first"
                ? "Newest first ↓"
                : "Oldest first ↑"}
            </button>
            <button type="button" onClick={() => setReplayIndex(0)}>Jump to Oldest</button>
            <button
              type="button"
              onClick={() => replayFixture && setReplayIndex(replayFixture.events.length - 1)}
            >
              Jump to Newest
            </button>
          </div>
          {recordingNotice && <section className={styles.fidelity}>{recordingNotice}</section>}
          {replayFixture && (
            <>
              <section className={styles.fidelity}>
                Source: {replayFixture.source === "synthetic"
                  ? "SYNTHETIC - ISOLATED"
                  : replayFixture.source === "imported"
                    ? "IMPORTED - READ ONLY"
                    : replayFixture.source === "live"
                      ? "LIVE CAPTURE"
                      : "HISTORY"}.
                {" "}
                Timing: {replayFixture.timingFidelity === "recorded" ? "recorded" : replayFixture.timingFidelity === "mixed" ? "mixed" : "unavailable/reconstructed"}.
                {" "}Raw payload stages: {replayFixture.rawPayloadFidelity === "recorded" ? "recorded" : "reconstructed"}.
                {" "}Event payload: {formatPayloadBytes(replayFixture.events.reduce((sum, event) => sum + payloadBytes(event.data), 0))}.
                {" "}Recording package: metadata and events separate from reconstructed stream size.
              </section>
              <input
                className={styles.seek}
                type="range"
                min={0}
                max={Math.max(replayFixture.events.length - 1, 0)}
                value={replayIndex}
                onChange={(event) => setReplayIndex(Number(event.target.value))}
                aria-label="Replay event position"
              />
              <div className={styles.sourceGrid}>
                <section className={styles.productionReadout}>
                  {orderedObservations(replayProjectionValue.messages, observationDirection).map((message, index) => (
                    <Message
                      key={(message.id as string | undefined) ?? `replay-${index}`}
                      message={message}
                      index={index}
                      isAssistant={message.role === "assistant"}
                      messages={replayProjectionValue.messages}
                    />
                  ))}
                  {!replayProjectionValue.messages.length && <div className={styles.empty}>Replay has not reached a message.</div>}
                </section>
                <section
                  ref={liveEventsRef}
                  className={`${styles.events} ${styles.liveEvents}`}
                  aria-label="Replay event timeline"
                  onScroll={(event) => {
                    const element = event.currentTarget
                    const following = observationDirection === "newest-first"
                      ? element.scrollTop < 24
                      : element.scrollHeight - element.scrollTop - element.clientHeight < 24
                    followingNewestRef.current = following
                    setFollowingNewest(following)
                  }}
                >
                  <div className={styles.journalTools}>
                    <button
                      type="button"
                      aria-pressed={largestPayloadsFirst}
                      onClick={() => setLargestPayloadsFirst((largest) => !largest)}
                    >
                      {largestPayloadsFirst ? "Largest payloads first: on" : "Largest payloads first: off"}
                    </button>
                    {largestPayloadsFirst && replayFixture.events.length > 0 && (
                      <span>
                        Largest event: {formatPayloadBytes(Math.max(...replayFixture.events.map((event) => payloadBytes(event.data))))}
                      </span>
                    )}
                  </div>
                  {(() => {
                    const visibleEvents = largestPayloadsFirst
                      ? [...replayProjectionValue.projected].sort(
                          (left, right) => payloadBytes(right.data) - payloadBytes(left.data)
                        )
                      : orderedObservations(replayProjectionValue.projected, observationDirection)
                    return visibleEvents.map((event) => {
                      const expanded = expandedReplayEvents.has(event.id)
                      const identity = eventOperationIdentity(event)
                      const byteCount = payloadBytes(event.data)
                      return (
                        <article className={styles.event} key={event.id}>
                          <time>{new Date(event.recordedAt).toLocaleTimeString()}</time>
                          <code>{event.type}</code>
                          <div className={styles.eventDiagnostics}>
                            <div>
                              Seq {event.sequence}
                              {identity ? ` · ${identity}` : ""}
                              {event.lifecycle ? ` · ${event.lifecycle}` : ""}
                              {" · "}{formatPayloadBytes(byteCount)}
                              {event.recordingKind === "delta" ? " · delta" : event.recordingKind === "checkpoint" ? " · checkpoint" : " · event"}
                            </div>
                            <pre>{summarize(event.data)}{event.recordingKind === "delta" ? "\n[delta: reconstructed suffix]" : event.recordingKind === "checkpoint" ? "\n[checkpoint: full recorded state]" : ""}</pre>
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedReplayEvents((current) => {
                                  const next = new Set(current)
                                  if (next.has(event.id)) next.delete(event.id)
                                  else next.add(event.id)
                                  return next
                                })
                              }
                            >
                              {expanded ? "Hide complete payload" : "Inspect complete payload"}
                            </button>
                            {expanded && (
                              <pre className={styles.completePayload}>{JSON.stringify(event.data, null, 2) ?? "null"}</pre>
                            )}
                          </div>
                        </article>
                      )
                    })
                  })()}
                </section>
              </div>
            </>
          )}
        </>
      )}
    </main>
  )
}

const container = document.querySelector("#ui-lab")
if (container) {
  createRoot(container).render(<UiLab />)
}
