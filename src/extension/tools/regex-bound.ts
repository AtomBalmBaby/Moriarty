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
const fs = require("node:fs"); const { StringDecoder } = require("node:string_decoder"); const { parentPort } = require("node:worker_threads")
parentPort.on("message", async (request) => {
  const results = []
  const unreadable = []
  try {
    const regex = new RegExp(request.pattern, request.flags)
    for (const file of request.files) {
      if (typeof file.text === "string") {
        let count = 0
        const hits = []
        let lineIndex = 0
        const lines = file.text.split(String.fromCharCode(10))
        for (const rawLine of lines) {
          const line = rawLine.endsWith(String.fromCharCode(13)) ? rawLine.slice(0, -1) : rawLine
          regex.lastIndex = 0
          if (regex.test(line)) {
            count++
            if (hits.length < request.maxLinesPerFile) hits.push({ line: lineIndex, text: line })
          }
          lineIndex++
        }
        results.push({ path: file.path, count, hits })
        continue
      }
      let stream
      try {
        stream = fs.createReadStream(file.path, { highWaterMark: 64 * 1024 })
      } catch {
        unreadable.push(file.path)
        continue
      }
      let carried = ""
      let lineIndex = 0
      let count = 0
      const hits = []
      let binary = false
      const decoder = new StringDecoder("utf8")
      const probeLine = (line) => {
        regex.lastIndex = 0
        if (regex.test(line)) {
          count++
          if (hits.length < request.maxLinesPerFile) hits.push({ line: lineIndex, text: line })
        }
      }
      try {
        for await (const chunk of stream) {
          if (chunk.includes(0)) { binary = true; break }
          const decoded = decoder.write(chunk)
          const combined = carried + decoded
          let start = 0
          while (true) {
            const newline = combined.indexOf(String.fromCharCode(10), start)
            if (newline < 0) break
            let line = combined.slice(start, newline)
            if (line.endsWith(String.fromCharCode(13))) line = line.slice(0, -1)
            probeLine(line)
            lineIndex++
            start = newline + 1
          }
          carried = combined.slice(start)
        }
        if (!binary) {
          const decoded = decoder.end()
          const combined = carried + decoded
          if (combined.length) probeLine(combined.endsWith(String.fromCharCode(13)) ? combined.slice(0, -1) : combined)
        }
      } catch {
        unreadable.push(file.path)
        continue
      }
      if (binary) unreadable.push(file.path)
      else results.push({ path: file.path, count, hits })
    }
    parentPort.postMessage({ ok: true, results, unreadable })
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error && error.message ? error.message : error) })
  }
})
`
export interface BoundedFile
{
  /** An absolute path the caller has already resolved and authorized. */
  path: string
  /** Provably current indexed text, when it is available. */
  text?: string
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