import { useEffect, useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"

import "./i18n"

import { EVENT_NAME, TODO_EVENT_NAME } from "../common/constants"
import type {
  UiLabHistorySummary,
  UiLabImportRecordingResult,
  UiLabObservationUpdate,
  UiLabReplayEvent,
  UiLabReplayFixture} from "../common/messaging/protocol"
import { redactSecrets } from "../common/secret-shield"
import type { ChatCompletionMessage, Conversation } from "../common/types"

import { Message } from "./message"
import { bridge, useServerEvent } from "./messaging"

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

const summarize = (data: unknown): string => 
{
  if (data == null) return "event"
  if (typeof data === "string") return redactSecrets(data).slice(0, 500)
  if (typeof data === "object") 
{
    const value = data as Record<string, unknown>
    if (typeof value.text === "string") return redactSecrets(value.text).slice(0, 500)
    if (typeof value.content === "string") return redactSecrets(value.content).slice(0, 500)
    if (typeof value.progress === "object" && value.progress) 
{
      const progress = value.progress as Record<string, unknown>
      return typeof progress.label === "string" ? progress.label : "inference progress"
    }
    if (Array.isArray(value)) return `${value.length} items`
  }
  return redactSecrets(JSON.stringify(data)).slice(0, 500)
}

type LabMode = "live" | "history" | "replay"
type ObservationDirection = "newest-first" | "oldest-first"

const OBSERVATION_DIRECTION_KEY = "moriarty.uiLab.observationDirection"

const readObservationDirection = (): ObservationDirection => 
{
  try 
{
    return localStorage.getItem(OBSERVATION_DIRECTION_KEY) === "oldest-first"
      ? "oldest-first"
      : "newest-first"
  }
 catch 
{
    return "newest-first"
  }
}

const orderedObservations = <T,>(items: T[], direction: ObservationDirection): T[] =>
  direction === "newest-first" ? [...items].reverse() : [...items]

const replayProjection = (events: UiLabReplayEvent[], endIndex: number) => 
{
  const cumulative = new Map<string, string>()
  const patchState = new Map<string, unknown>()
  const projected: UiLabReplayEvent[] = []
  const messages: ChatCompletionMessage[] = []

  for (const event of events.slice(0, endIndex + 1)) 
{
    let data = event.data
    if (event.patch && data && typeof data === "object") 
{
      data = { ...(data as Record<string, unknown>) }
    }
    if (event.textChange) 
{
      for (const field of ["text", "content"]) 
{
        const key = `${event.type}:${field}`
        const base = cumulative.get(key) ?? ""
        const change = event.textChange
        if (change.field === field) 
{
          if (event.replacement) 
{
            cumulative.set(key, typeof event.data === "object" && event.data
              ? String((event.data as Record<string, unknown>)[field] ?? "")
              : base)
          }
 else 
{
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
    }
 else if (event.patch && data && typeof data === "object") 
{
      const previous = patchState.get(event.type) && typeof patchState.get(event.type) === "object"
        ? patchState.get(event.type) as Record<string, unknown>
        : {}
      const next = { ...previous, ...event.patch }
      patchState.set(event.type, next)
      data = next
    }
    if (data && typeof data === "object") 
{
      const copy = { ...(data as Record<string, unknown>) }
      for (const field of ["text", "content"]) 
{
        if (typeof copy[field] !== "string") continue
        const nextText = copy[field] as string
        const key = `${event.type}:${field}`
        if (event.recordingKind === "delta") 
{
          cumulative.set(key, (cumulative.get(key) ?? "") + nextText)
        }
 else 
{
          cumulative.set(key, nextText)
        }
        copy[field] = cumulative.get(key)
      }
      data = copy
    }
    projected.push({ ...event, data })

    if (event.type === EVENT_NAME.moriartyOnCompletion && data) 
{
      const incoming = data as ChatCompletionMessage
      let index = -1
      for (let i = messages.length - 1; i >= 0; i--) 
{
        if (messages[i].role === "assistant") 
{
          index = i
          break
        }
      }
      if (index >= 0) messages[index] = incoming
      else messages.push(incoming)
    }
    if (event.type === EVENT_NAME.moriartyAddMessage && data) 
{
      messages.push(data as ChatCompletionMessage)
    }
  }
  return { projected, messages }
}

export const UiLab = () => 
{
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
  const [recordingNotice, setRecordingNotice] = useState("")

  useEffect(() => 
{
    modeRef.current = mode
  }, [mode])

  useEffect(() => 
{
    try 
{
      localStorage.setItem(OBSERVATION_DIRECTION_KEY, observationDirection)
    }
 catch 
{
      // Direction remains available for this mount if storage is unavailable.
    }
  }, [observationDirection])

  const observe = (type: string, data: unknown) => 
{
    if (modeRef.current !== "live") return
    const now = Date.now()
    setObservations((current) => 
{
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
      if (existing && elapsed <= 1000 && JSON.stringify(existing.fullData) === JSON.stringify(data)) 
{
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
      const cumulative = type === EVENT_NAME.moriartyOnReasoning ||
        type === EVENT_NAME.moriartyOnCompletion ||
        type === EVENT_NAME.moriartyInferenceProgress
      if (existing && elapsed <= 250 && cumulative) 
{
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
        type === EVENT_NAME.moriartyToolSteps ||
        type === EVENT_NAME.moriartyReplySteps ||
        type === TODO_EVENT_NAME.changed
      if (existing && elapsed <= 250 && meaningfulCoalescible) 
{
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

  useServerEvent(EVENT_NAME.moriartyAddMessage, (data) => observe(EVENT_NAME.moriartyAddMessage, data))
  useServerEvent(EVENT_NAME.moriartyOnCompletion, (data) => observe(EVENT_NAME.moriartyOnCompletion, data))
  useServerEvent(EVENT_NAME.moriartyOnLoading, (data) => observe(EVENT_NAME.moriartyOnLoading, data))
  useServerEvent(EVENT_NAME.moriartyInferenceProgress, (data) => observe(EVENT_NAME.moriartyInferenceProgress, data))
  useServerEvent(EVENT_NAME.moriartyOnReasoning, (data) => observe(EVENT_NAME.moriartyOnReasoning, data))
  useServerEvent(EVENT_NAME.moriartyStopGeneration, (data) => observe(EVENT_NAME.moriartyStopGeneration, data))
  useServerEvent(EVENT_NAME.moriartyToolSteps, (data) => observe(EVENT_NAME.moriartyToolSteps, data))
  useServerEvent(EVENT_NAME.moriartyReplySteps, (data) => observe(EVENT_NAME.moriartyReplySteps, data))
  useServerEvent(TODO_EVENT_NAME.changed, (data) => observe(TODO_EVENT_NAME.changed, data))

  useEffect(() => 
{
    document.title = `Moriarty UI Lab - ${mode.toUpperCase()}`
  }, [mode])

  useEffect(() => 
{
    let cancelled = false
    bridge
      .request(EVENT_NAME.moriartyUiLabReady)
      .then((entries) => 
{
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
      .request(EVENT_NAME.moriartyUiLabGetUnfiltered)
      .then((entries) => 
{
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
      .request(EVENT_NAME.moriartyUiLabGetHistory)
      .then((entries) => !cancelled && setHistory(entries))
      .catch(() => undefined)
    bridge
      .request(EVENT_NAME.moriartyUiLabGetReplayFixtures)
      .then((entries) => !cancelled && setReplayFixtures(entries))
      .catch(() => undefined)
    return () => 
{
      cancelled = true
    }
  }, [])

  useEffect(() => 
{
    let cancelled = false
    const refresh = () => 
{
      bridge
        .request(EVENT_NAME.moriartyUiLabGetObservationMetrics)
        .then((metrics) => !cancelled && setObservationMetrics(metrics))
        .catch(() => undefined)
    }
    refresh()
    const timer = setInterval(refresh, 2000)
    return () => 
{
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  useEffect(() => 
{
    const onKeyDown = (event: KeyboardEvent) => 
{
      if (event.key === "Escape") setMode("live")
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  useEffect(() => 
{
    if (mode !== "replay" || replayPaused || !followingNewestRef.current) return
    const element = liveEventsRef.current
    if (element) 
{
      requestAnimationFrame(() => 
{
        element.scrollTo({
          top: observationDirection === "newest-first" ? 0 : element.scrollHeight,
          behavior: "smooth"
        })
      })
    }
  }, [replayIndex, mode, replayPaused, observationDirection])

  useEffect(() => 
{
    if (!followingNewestRef.current) return
    const element = liveEventsRef.current
    if (element) 
{
      requestAnimationFrame(() => 
{
        element.scrollTo({
          top: observationDirection === "newest-first" ? 0 : element.scrollHeight,
          behavior: "smooth"
        })
      })
    }
  }, [observations, unfilteredObservations, observationFilter, observationDirection])

  const openHistory = async (id: string) => 
{
    const conversation = await bridge.request(EVENT_NAME.moriartyUiLabGetHistoryConversation, id)
    setSelectedHistory(conversation)
  }

  const openReplay = async (id: string) => 
{
    const fixture = await bridge.request(EVENT_NAME.moriartyUiLabGetReplayFixture, id)
    setReplayFixture(fixture)
    setReplayIndex(0)
    setReplayPaused(true)
  }

  const exportRecording = async () => 
{
    setRecordingNotice("Exporting retained recording...")
    try 
{
      await bridge.request(EVENT_NAME.moriartyUiLabExportRecording)
      setRecordingNotice("Recording export complete")
    }
 catch (error) 
{
      setRecordingNotice(error instanceof Error ? `Export failed: ${error.message}` : "Recording export failed")
    }
  }

  const copyRecording = async () => 
{
    setRecordingNotice("Copying retained recording...")
    try 
{
      const result = await bridge.request(EVENT_NAME.moriartyUiLabCopyRecording)
      setRecordingNotice(result.copied
        ? `Copied ${result.eventCount} retained recording events to the clipboard`
        : `Clipboard copy failed: ${result.error ?? "unknown error"}`)
    }
 catch (error) 
{
      setRecordingNotice(error instanceof Error ? `Clipboard copy failed: ${error.message}` : "Clipboard copy failed")
    }
  }

  const importRecording = async () => 
{
    setRecordingNotice("Importing recording...")
    try 
{
      const result = await bridge.request(
        EVENT_NAME.moriartyUiLabImportRecording,
        undefined,
        { timeoutMs: 300_000 }
      ) as UiLabImportRecordingResult
      if (result.imported) 
{
        if (result.fixture) 
{
          setReplayFixture(result.fixture)
        }
 else if (result.fixtureId) 
{
          const fixture = await bridge.request(EVENT_NAME.moriartyUiLabGetReplayFixture, result.fixtureId)
          setReplayFixture(fixture)
        }
        setReplayFixtures((fixtures) =>
          result.fixture
            ? [
                ...fixtures.filter((fixture) => fixture.id !== result.fixture?.id),
                {
                  id: result.fixture.id,
                  title: result.fixture.title,
                  source: result.fixture.source,
                  createdAt: result.fixture.createdAt,
                  timingFidelity: result.fixture.timingFidelity,
                  rawPayloadFidelity: result.fixture.rawPayloadFidelity
                }
              ]
            : fixtures
        )
        setReplayIndex(0)
        setReplayPaused(true)
        setMode("replay")
        setRecordingNotice("Imported recording - read only")
      }
 else 
{
        const diagnostics = result.diagnostics?.length
          ? ` Diagnostics: ${result.diagnostics.join(" | ")}`
          : ""
        setRecordingNotice(result.error ? `Import failed: ${result.error}.${diagnostics}` : `Import cancelled.${diagnostics}`)
      }
    }
 catch (error) 
{
      setRecordingNotice(error instanceof Error ? `Import failed: ${error.message}` : "Import failed")
    }
  }

  const replayProjectionValue = useMemo(
    () => replayFixture ? replayProjection(replayFixture.events, replayIndex) : { projected: [], messages: [] },
    [replayFixture, replayIndex]
  )

  useEffect(() => 
{
    if (mode !== "replay" || replayPaused || !replayFixture) return
    if (replayIndex >= replayFixture.events.length - 1) 
{
      setReplayPaused(true)
      return
    }
    const current = replayFixture.events[replayIndex]
    const next = replayFixture.events[replayIndex + 1]
    const delay = replayFixture.timingFidelity === "recorded"
      ? Math.max(10, (next.recordedAt - current.recordedAt) / replaySpeed)
      : 250 / replaySpeed
    const timer = setTimeout(() => setReplayIndex((index) => Math.min(index + 1, replayFixture.events.length - 1)), delay)
    return () => clearTimeout(timer)
  }, [mode, replayPaused, replayFixture, replayIndex, replaySpeed])

  const modeClass = mode === "replay" ? styles.replay : mode === "history" ? styles.history : ""
  const modeLabel = mode === "replay"
    ? "REPLAY - READ ONLY"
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
                onChange={(event) => 
{
                  const next = Number(event.target.value)
                  setCoalesceWindowMs(next)
                  void bridge.request(EVENT_NAME.moriartyUiLabSetObservationFilter, {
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
              onClick={() => 
{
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
              onClick={() => 
{
                if (liveEventsRef.current) 
{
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
            onScroll={(event) => 
{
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
              <article className={styles.event} key={observation.id} onClick={() => 
{
                setExpandedObservations((current) => 
{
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
      {mode === "replay" && (
        <>
          <section className={styles.replayNotice}>
            Replay is read-only. Recorded effects never dispatch approvals, tools, files, terminals or live inference.
          </section>
          <div className={styles.replayControls}>
            <button type="button" onClick={() => void exportRecording()}>Export Recording</button>
            <button type="button" onClick={() => void copyRecording()} title="Copy the complete recording JSON to the clipboard">📋 Copy Recording</button>
            <button type="button" onClick={() => void importRecording()}>Import Recording</button>
            <select value={replayFixture?.id ?? ""} onChange={(event) => void openReplay(event.target.value)}>
              <option value="">Select recorded fixture</option>
              {replayFixtures.map((fixture) => (
                <option key={fixture.id} value={fixture.id}>{fixture.title}</option>
              ))}
            </select>
            <button type="button" disabled={!replayFixture} onClick={() => setReplayIndex(0)}>Reset</button>
            <button type="button" disabled={!replayFixture} onClick={() => setReplayPaused((paused) => !paused)}>
              {replayPaused ? "Play" : "Pause"}
            </button>
            <button type="button" disabled={!replayFixture} onClick={() => setReplayIndex((index) => Math.min(index + 1, (replayFixture?.events.length ?? 1) - 1))}>Step</button>
            <select value={replaySpeed} onChange={(event) => setReplaySpeed(Number(event.target.value))}>
              <option value={0.25}>0.25x</option>
              <option value={1}>1x original</option>
              <option value={4}>4x</option>
            </select>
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
                Source: {replayFixture.source === "imported" ? "IMPORTED - READ ONLY" : replayFixture.source === "live" ? "LIVE CAPTURE" : "HISTORY"}.
                {" "}
                Timing: {replayFixture.timingFidelity === "recorded" ? "recorded" : replayFixture.timingFidelity === "mixed" ? "mixed" : "unavailable/reconstructed"}.
                {" "}Raw payload stages: {replayFixture.rawPayloadFidelity === "recorded" ? "recorded" : "reconstructed"}.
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
                  onScroll={(event) => 
{
                    const element = event.currentTarget
                    const following = observationDirection === "newest-first"
                      ? element.scrollTop < 24
                      : element.scrollHeight - element.scrollTop - element.clientHeight < 24
                    followingNewestRef.current = following
                    setFollowingNewest(following)
                  }}
                >
                  {orderedObservations(replayProjectionValue.projected, observationDirection).map((event) => (
                    <article className={styles.event} key={event.id}>
                      <time>{new Date(event.recordedAt).toLocaleTimeString()}</time>
                      <code>{event.type}</code>
                      <pre>{summarize(event.data)}{event.recordingKind === "delta" ? "\n[delta: reconstructed suffix]" : event.recordingKind === "checkpoint" ? "\n[checkpoint: full recorded state]" : ""}</pre>
                    </article>
                  ))}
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
if (container) 
{
  createRoot(container).render(<UiLab />)
}
