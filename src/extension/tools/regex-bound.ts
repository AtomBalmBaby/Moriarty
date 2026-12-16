/**
 * A regular expression evaluated under an enforced wall-clock bound.
 *
 * `RegExp.test` is synchronous, so no deadline, cancellation or timeout inside the
 * extension host can interrupt it: one pathological line runs past any bound the
 * caller sets. This module hands the evaluation to a worker thread, which the
 * caller may stop at any moment. Stopping the thread ends the expression's work,
 * so every call reaches a truthful terminal state instead of hanging.
 *
 * The script is self-contained CommonJS passed with `eval`, so it needs no bundled
 * file, no path resolution and no build step to be found.
 */
import { Worker } from "worker_threads"

/** How long one bounded evaluation may run before its worker is stopped. */
export const REGEX_EVALUATION_MS = 5000

const SCRIPT = `
"use strict"
const fs = require("node:fs"); const { parentPort } = require("node:worker_threads")
parentPort.on("message", (request) => {
  const results = []
  const unreadable = []
  try {
    const regex = new RegExp(request.pattern, request.flags)
    for (const file of request.files) {
      let stat
      try {
        stat = fs.statSync(file.path)
      } catch {
        unreadable.push(file.path)
        continue
      }
      if (stat.size > request.maxBytes) {
        unreadable.push(file.path)
        continue
      }
      const text = fs.readFileSync(file.path, "utf8")
      const lines = text.split(/\\r?\\n/)
      let count = 0
      const hits = []
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]
        const probe = line.length > request.maxLineChars ? line.slice(0, request.maxLineChars) : line
        regex.lastIndex = 0
        if (regex.test(probe)) {
          count++
          if (hits.length < request.maxLinesPerFile) hits.push({ line: index, text: lines[index] })
        }
      }
      results.push({ path: file.path, count, hits })
    }
    parentPort.postMessage({ ok: true, results, unreadable })
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String((error && error.message) || error) })
  }
})
`

export interface BoundedFile
{
  /** An absolute path the caller has already resolved and authorized. */
  path: string
}

export interface BoundedRequest
{
  files: readonly BoundedFile[]
  pattern: string
  flags?: string
  /** How long the evaluation may run before it is stopped. */
  deadlineMs: number
  signal?: AbortSignal
  maxBytes?: number
  maxLineChars?: number
  /** Matched lines kept per file, so the reply stays bounded. */
  maxLinesPerFile?: number
}

export interface BoundedFileResult
{
  path: string
  count: number
  hits: { line: number; text: string }[]
}

/** How a bounded evaluation ended without producing results. */
export type BoundedStop = "timed_out" | "cancelled" | "failed"

/** What a bounded evaluation produced, or how it ended without producing one. */
export type BoundedOutcome =
  | { stopped: undefined; results: BoundedFileResult[]; unreadable: string[]; ms: number }
  | { stopped: BoundedStop; detail?: string; ms: number }

/** What one evaluation reported: the result, or the way it ended. */
interface BoundedReply
{
  stopped?: BoundedStop
  detail?: string
  results?: BoundedFileResult[]
  unreadable?: string[]
}

/**
 * Evaluates one expression across the given files under an enforced bound. The
 * worker is stopped when the deadline passes or the signal fires, so the call
 * always answers. A failure of the worker is reported, never swallowed: the
 * caller says the search did not run rather than answering with no matches.
 */
export async function evaluateBounded(request: BoundedRequest): Promise<BoundedOutcome>
{
  const started = Date.now()
  const worker = new Worker(SCRIPT, { eval: true })
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  /** Ends the expression's work: stopping the thread is what interrupts it. */
  const stop = (): void =>
  {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    if (onAbort && request.signal) request.signal.removeEventListener("abort", onAbort)
    void worker.terminate().catch(() => undefined)
  }

  return new Promise<BoundedOutcome>((resolve) =>
  {
    const finish = (reply: BoundedReply): void =>
    {
      const ms = Date.now() - started
      if (reply.stopped)
        resolve({ stopped: reply.stopped, ...(reply.detail ? { detail: reply.detail } : {}), ms })
      else resolve({ stopped: undefined, results: reply.results ?? [], unreadable: reply.unreadable ?? [], ms })
      stop()
    }
    onAbort = () => finish({ stopped: "cancelled", ...(request.signal?.reason ? { detail: String(request.signal.reason) } : {}) })
    timer = setTimeout(() => finish({ stopped: "timed_out", detail: `the evaluation ran past ${request.deadlineMs} ms and was stopped` }), Math.max(0, request.deadlineMs))
    timer.unref?.()
    if (request.signal) request.signal.addEventListener("abort", onAbort, { once: true })

    worker.on("message", (reply: { ok: boolean; results?: BoundedFileResult[]; unreadable?: string[]; error?: string }) =>
    {
      if (reply.ok) finish({ results: reply.results ?? [], unreadable: reply.unreadable ?? [] })
      else finish({ stopped: "failed", ...(reply.error ? { detail: reply.error } : {}) })
    })
    worker.on("error", (error) => finish({ stopped: "failed", detail: error.message }))
    worker.on("exit", (code) =>
    {
      if (!settled) finish({ stopped: "failed", detail: `the evaluation worker exited with code ${code}` })
    })

    worker.postMessage({
      pattern: request.pattern,
      flags: request.flags ?? "g",
      files: request.files,
      maxBytes: request.maxBytes ?? Number.MAX_SAFE_INTEGER,
      maxLineChars: request.maxLineChars ?? 2000,
      maxLinesPerFile: request.maxLinesPerFile ?? 50
    })
  })
}