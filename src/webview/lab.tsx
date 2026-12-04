import { createRoot } from "react-dom/client"
import { useEffect, useState } from "react"

import { EVENT_NAME, TODO_EVENT_NAME } from "../common/constants"
import { redactSecrets } from "../common/secret-shield"
import { bridge, useServerEvent } from "./messaging"

import styles from "./styles/lab.module.css"

interface Observation {
  id: number
  type: string
  summary: string
  at: number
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

export const UiLab = () => {
  const [observations, setObservations] = useState<Observation[]>([])

  const observe = (type: string, data: unknown) => {
    setObservations((current) => [
      ...current.slice(-199),
      { id: Date.now() + Math.random(), type, summary: summarize(data), at: Date.now() }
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
    document.title = "Moriarty UI Lab - Live"
    let cancelled = false
    bridge
      .request(EVENT_NAME.twinnyUiLabReady)
      .then((entries) => {
        if (cancelled) return
        setObservations(entries.map((entry) => ({
          id: entry.sequence,
          type: entry.type,
          summary: summarize(entry.data),
          at: entry.observedAt
        })))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <main className={styles.lab}>
      <header className={styles.header}>
        <div>
          <div className={styles.mode}>LIVE - READ ONLY</div>
          <h1>Moriarty UI Lab</h1>
        </div>
        <div className={styles.status}>{observations.length} observations</div>
      </header>
      <section className={styles.notice}>
        This panel is observational. It does not send chat, tool, approval, conversation or terminal commands.
      </section>
      <section className={styles.events} aria-label="Live host observations">
        {observations.length === 0 ? (
          <div className={styles.empty}>Waiting for production host events.</div>
        ) : (
          observations.slice().reverse().map((observation) => (
            <article className={styles.event} key={observation.id}>
              <time>{new Date(observation.at).toLocaleTimeString()}</time>
              <code>{observation.type}</code>
              <pre>{observation.summary}</pre>
            </article>
          ))
        )}
      </section>
    </main>
  )
}

const container = document.querySelector("#ui-lab")
if (container) {
  createRoot(container).render(<UiLab />)
}
