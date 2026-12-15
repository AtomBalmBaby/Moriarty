import BetterSqlite from "better-sqlite3"
import fs from "node:fs"
import path from "node:path"

import { openBetterSqlite } from "../../common/better-sqlite"
import type { UiFrameworkEnvelope, UiFrameworkSource } from "../../common/ui-framework/pipeline"
import type { UiFrameworkPipeline } from "./pipeline"

export interface SessionJournalOptions {
  databaseDirectory: string
  workSessionId?: string
  maxPendingEvents?: number
  batchSize?: number
  flushIntervalMs?: number
}

export interface SessionJournalMetrics {
  databasePath: string
  eventCount: number
  blobCount: number
  blobReferenceCount: number
  databaseBytes: number
  queueDepth: number
  maxQueueDepth: number
  maxQueueConfigured: number
  unrecordedEventCount: number
  writeLatencyMaxMs: number
  writeLatencyLastMs: number
  recoveryTimeMs: number
  recoveryInterruptedBlobCount: number
  foregroundBlobId: string | null
  journalRevision: number
  subscriptionCount: number
  sharedQueryCount: number
  unavailable: string[]
}

export type SessionJournalQueryKind =
  | "events"
  | "blobs"
  | "foreground"
  | "blob-detail"
  | "chronological-range"
  | "latest-activity"

export interface SessionJournalQueryParams {
  kind: SessionJournalQueryKind
  workSessionId?: string
  source?: UiFrameworkSource
  sourceSessionId?: string
  category?: string
  correlationId?: string
  blobId?: string
  startSequence?: number
  endSequence?: number
  fromTimestamp?: number
  toTimestamp?: number
  cursor?: string
  limit?: number
}

export interface SessionJournalSubscriptionOptions {
  deliverInitial?: boolean
  changedOnly?: boolean
}

export interface SessionJournalSubscriptionResult {
  mode: "initial" | "changed" | "empty"
  revision: number
  cursor: string | null
  hasMore: boolean
  data: UiFrameworkEnvelope[] | SessionBlob[] | SessionBlob | null
}

export interface SessionJournalSubscription {
  id: string
  unsubscribe(): void
  update(params: SessionJournalQueryParams): SessionJournalSubscriptionResult
  snapshot(): SessionJournalSubscriptionResult
}

interface SessionJournalSubscriptionHandle {
  id: string
  params: SessionJournalQueryParams
  listener: (result: SessionJournalSubscriptionResult) => void
  changedOnly: boolean
  lastJson: string | null
  last: SessionJournalSubscriptionResult
}

export interface SessionBlob {
  id: string
  workSessionId: string
  source: UiFrameworkSource
  category: string
  title: string | null
  description: string | null
  state: "active" | "completed" | "cancelled" | "failed" | "corrected" | "interrupted"
  foreground: boolean
  startedAt: number
  completedAt: number | null
  operationId: string | null
  requestId: string | null
  invocationId: string | null
  executionId: string | null
  correlationId: string | null
}

interface BlobDatabaseRow {
  id: string
  work_session_id: string
  source: UiFrameworkSource
  category: string
  title: string | null
  description: string | null
  state: "active" | "completed" | "cancelled" | "failed" | "corrected" | "interrupted"
  foreground: number
  started_at: number
  completed_at: number | null
  operation_id: string | null
  request_id: string | null
  invocation_id: string | null
  execution_id: string | null
  correlation_id: string | null
}
export interface SessionJournalBenchmark {
  eventCount: number
  elapsedMs: number
  throughputPerSecond: number
  queueDepth: number
  unrecordedEventCount: number
  databaseBytes: number
  processHeapUsedBytes: number
  writeLatencyLastMs: number
}

export const defaultSessionJournalDirectory = (globalStorageDirectory: string) =>
  path.join(globalStorageDirectory, "session-journal")

export const sessionJournalDatabaseName = (workSessionId: string) =>
  `session-${workSessionId.replace(/[^a-zA-Z0-9_.-]/g, "-")}.sqlite`

export class WidgetZeroSessionJournal {
  private readonly database: BetterSqlite.Database
  private readonly unsubscribe: () => void
  private readonly queue: UiFrameworkEnvelope[] = []
  private readonly subscriptions = new Map<string, SessionJournalSubscriptionHandle>()
  private subscriptionTimer: ReturnType<typeof setTimeout> | undefined
  private subscriptionRevision = 0
  private subscriptionSequence = 0

  private readonly maxQueueDepth: number
  private readonly batchSize: number
  private readonly flushIntervalMs: number
  private timer: ReturnType<typeof setTimeout> | undefined
  private unrecordedEventCount = 0
  private writeLatencyLastMs = 0
  private writeLatencyMaxMs = 0
  private peakQueueDepth = 0
  private recoveryTimeMs = 0
  private recoveryInterruptedBlobCount = 0
  private closed = false

  public constructor(pipeline: UiFrameworkPipeline, options: SessionJournalOptions) {
    fs.mkdirSync(options.databaseDirectory, { recursive: true })
    const workSessionId = options.workSessionId ?? "moriarty-default-session"
    const databasePath = path.join(options.databaseDirectory, sessionJournalDatabaseName(workSessionId))
    this.database = openBetterSqlite(databasePath)
    this.database.pragma("foreign_keys = ON")
    this.database.pragma("busy_timeout = 5000")
    this.database.pragma("synchronous = FULL")
    this.database.pragma("journal_mode = WAL")
    this.maxQueueDepth = Math.max(1, options.maxPendingEvents ?? 4096)
    this.batchSize = Math.max(1, options.batchSize ?? 128)
    this.flushIntervalMs = Math.max(1, options.flushIntervalMs ?? 10)
    this.initializeSchema()
    const recoveryStarted = performance.now()
    this.recover(workSessionId)
    this.database.prepare("INSERT OR IGNORE INTO journal_meta (key, value) VALUES ('reactive_revision', '0')").run()
    const revisionRow = this.database.prepare("SELECT value FROM journal_meta WHERE key = 'reactive_revision'").get() as { value: string } | undefined
    this.subscriptionRevision = Number(revisionRow?.value ?? "0")
    this.recoveryTimeMs = performance.now() - recoveryStarted
    this.unsubscribe = pipeline.subscribe("any", (envelope) => this.enqueue(envelope))
  }

  public get filePath(): string {
    return this.database.name
  }

  public get pendingCount(): number {
    return this.queue.length
  }

  public flush(): number {
    if (this.closed || this.queue.length === 0) return 0
    const batch = this.queue.splice(0, this.batchSize)
    const started = performance.now()
    try {
      this.database.transaction(() => {
        for (const envelope of batch) this.writeEnvelope(envelope)
      })()
      this.writeLatencyLastMs = performance.now() - started
      this.writeLatencyMaxMs = Math.max(this.writeLatencyMaxMs, this.writeLatencyLastMs)
      if (this.queue.length > 0) this.scheduleFlush()
      return batch.length
    } catch {
      this.unrecordedEventCount += batch.length
      if (this.queue.length > 0) this.scheduleFlush()
      return 0
    }
  }

  public benchmark(eventCount: number, payloadBytes = 128): SessionJournalBenchmark {
    const count = Math.max(1, Math.floor(eventCount))
    const payload = "x".repeat(Math.max(1, Math.floor(payloadBytes)))
    const started = performance.now()
    const events: UiFrameworkEnvelope[] = []
    for (let index = 0; index < count; index++) {
      events.push({
        envelopeVersion: 1,
        id: `benchmark-${index}-${Date.now()}`,
        producerId: `benchmark:${index}`,
        workSessionId: "journal-benchmark",
        sourceSessionId: "journal-benchmark-live",
        source: "synthetic",
        sequence: index + 1,
        timestamp: Date.now(),
        category: "benchmark.event",
        role: "fragment",
        lifecycle: "updated",
        payload: { index, payload }
      })
    }
    this.database.transaction(() => {
      for (const envelope of events) this.writeEnvelope(envelope)
    })()
    const elapsedMs = performance.now() - started
    return {
      eventCount: count,
      elapsedMs,
      throughputPerSecond: count / (elapsedMs / 1000),
      queueDepth: this.queue.length,
      unrecordedEventCount: this.unrecordedEventCount,
      databaseBytes: this.databaseSizeBytes(),
      processHeapUsedBytes: process.memoryUsage().heapUsed,
      writeLatencyLastMs: this.writeLatencyLastMs
    }
  }

  public blobs(): SessionBlob[] {
    const rows = this.database.prepare(`
      SELECT id, work_session_id, source, category, title, description, state, foreground,
             started_at, completed_at, operation_id, request_id, invocation_id, execution_id, correlation_id
      FROM blobs ORDER BY started_at, sequence_position
    `).all() as BlobDatabaseRow[]
    return rows.map((row) => ({
      id: row.id,
      workSessionId: row.work_session_id,
      source: row.source,
      category: row.category,
      title: row.title,
      description: row.description,
      state: row.state,
      foreground: row.foreground === 1,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      operationId: row.operation_id,
      requestId: row.request_id,
      invocationId: row.invocation_id,
      executionId: row.execution_id,
      correlationId: row.correlation_id
    }))
  }

  public journalRevision(): number {
  return this.subscriptionRevision
}
  public query(params: SessionJournalQueryParams): SessionJournalSubscriptionResult {
  return this.evaluateQuery(params)
}
  public evaluateQuery(params: SessionJournalQueryParams): SessionJournalSubscriptionResult {
  return this.evaluateQueryForParams(params)
}
  public subscribe(
  params: SessionJournalQueryParams,
  listener: (result: SessionJournalSubscriptionResult) => void,
  options: SessionJournalSubscriptionOptions = {}
  ): () => void {
  return this.subscribeQuery(params, listener, options).unsubscribe
}
  public subscribeQuery(
  params: SessionJournalQueryParams,
  listener: (result: SessionJournalSubscriptionResult) => void,
  options: SessionJournalSubscriptionOptions = {}
  ): SessionJournalSubscription {
  const id = `journal-sub-${++this.subscriptionSequence}`
  const initial = this.evaluateQueryForParams(params)
  const handle: SessionJournalSubscriptionHandle = {
  id, params: { ...params }, listener, changedOnly: options.changedOnly === true,
  lastJson: options.changedOnly ? JSON.stringify(initial.data) : null,
  last: initial
}
  this.subscriptions.set(id, handle)
  if (options.deliverInitial !== false && !options.changedOnly) listener({ ...initial, mode: initial.data === null || (Array.isArray(initial.data) && initial.data.length === 0) ? "empty" : "initial" })
  let unsubscribed = false
  return {
  id,
  unsubscribe: () => {
  if (unsubscribed) return
  unsubscribed = true
  this.subscriptions.delete(id)
},
  update: (nextParams) => {
  handle.params = { ...nextParams }
  const result = this.evaluateQueryForParams(nextParams)
  handle.last = result
  handle.lastJson = JSON.stringify(result.data)
  listener({ ...result, mode: "changed" })
  return result
},
  snapshot: () => handle.last
}
}
  public subscribeToQuery(
  params: SessionJournalQueryParams,
  listener: (result: SessionJournalSubscriptionResult) => void,
  options: SessionJournalSubscriptionOptions = {}
  ): () => void {
  return this.subscribe(params, listener, options)
}

  public events(limit = 1000): UiFrameworkEnvelope[] {
    const rows = this.database.prepare(`
      SELECT payload_json FROM events ORDER BY sequence DESC LIMIT ?
    `).all(Math.max(1, limit)) as Array<{ payload_json: string }>
    return rows.map((row) => JSON.parse(row.payload_json) as UiFrameworkEnvelope).reverse()
  }

  public metrics(): SessionJournalMetrics {
    const eventCount = (this.database.prepare("SELECT COUNT(*) AS count FROM events").get() as { count: number }).count
    const blobCount = (this.database.prepare("SELECT COUNT(*) AS count FROM blobs").get() as { count: number }).count
    const blobReferenceCount = (this.database.prepare("SELECT COUNT(*) AS count FROM blob_events").get() as { count: number }).count
    const foreground = this.database.prepare("SELECT id FROM blobs WHERE foreground = 1 LIMIT 1").get() as { id: string } | undefined
    return {
      databasePath: this.database.name,
      eventCount,
      blobCount,
      blobReferenceCount,
      databaseBytes: this.databaseSizeBytes(),
      queueDepth: this.queue.length,
      maxQueueDepth: this.peakQueueDepth,
      maxQueueConfigured: this.maxQueueDepth,
      unrecordedEventCount: this.unrecordedEventCount,
      writeLatencyMaxMs: this.writeLatencyMaxMs,
      writeLatencyLastMs: this.writeLatencyLastMs,
      recoveryTimeMs: this.recoveryTimeMs,
      recoveryInterruptedBlobCount: this.recoveryInterruptedBlobCount,
      foregroundBlobId: foreground?.id ?? null,
      journalRevision: this.subscriptionRevision,
      subscriptionCount: this.subscriptions.size,
      sharedQueryCount: this.sharedQueryCount(),
      unavailable: ["renderer heap", "renderer DOM", "layout/long-task cost"]
    }
  }

  public close(): void {
    if (this.subscriptionTimer) clearTimeout(this.subscriptionTimer)
    this.subscriptions.clear()
    if (this.closed) return
    if (this.timer) clearTimeout(this.timer)
    this.unsubscribe()
    while (this.queue.length > 0) {
      if (this.flush() === 0) break
    }
    if (this.timer) clearTimeout(this.timer)
    this.closed = true

    this.database.pragma("wal_checkpoint(PASSIVE)")
    this.database.close()
  }

  private sharedQueryCount(): number {
    const counts = new Map<string, number>()
    for (const handle of this.subscriptions.values()) {
      const key = JSON.stringify(handle.params)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    let shared = 0
    for (const count of counts.values()) if (count > 1) shared++
    return shared
  }

  public dispose(): void {
    this.close()
  }

  private scheduleSubscriptionEvaluation(): void {
    if (this.closed || this.subscriptionTimer) return
    this.subscriptionTimer = setTimeout(() => {
      this.subscriptionTimer = undefined
      const sharedResults = new Map<string, SessionJournalSubscriptionResult>()
      for (const handle of [...this.subscriptions.values()]) {
        const key = JSON.stringify(handle.params)
        let result = sharedResults.get(key)
        if (!result) {
          result = this.evaluateQueryForParams(handle.params)
          sharedResults.set(key, result)
        }
        const nextJson = JSON.stringify(result.data)
        if (handle.changedOnly && nextJson === handle.lastJson) continue
        if (!handle.changedOnly && nextJson === handle.lastJson && result.revision === handle.last.revision) continue
        handle.last = result
        handle.lastJson = nextJson
        try {
          handle.listener({ ...result, mode: result.data === null || (Array.isArray(result.data) && result.data.length === 0) ? "empty" : "changed" })
        } catch (error) {
          void error
        }
      }
    }, 1)
  }
  private evaluateQueryForParams(params: SessionJournalQueryParams): SessionJournalSubscriptionResult {
    const limit = Math.min(1000, Math.max(1, Math.floor(params.limit ?? 100)))
    const revision = this.subscriptionRevision
    if (params.kind === "blobs" || params.kind === "foreground" || params.kind === "blob-detail") {
      if (params.kind === "blob-detail" && params.blobId) {
        const row = this.database.prepare(
          `SELECT id, work_session_id, source, category, title, description, state, foreground, started_at, completed_at, operation_id, request_id, invocation_id, execution_id, correlation_id
          FROM blobs WHERE id = ? AND (? IS NULL OR work_session_id = ?) LIMIT 1`
        ).get(params.blobId, params.workSessionId ?? null, params.workSessionId ?? null) as BlobDatabaseRow | undefined
        const blob = row ? this.mapBlobRow(row) : null
        return { mode: blob ? "initial" : "empty", revision, cursor: null, hasMore: false, data: blob }
      }
      const clauses: string[] = []
      const values: unknown[] = []
      if (params.workSessionId) { clauses.push("work_session_id = ?"); values.push(params.workSessionId) }
      if (params.source) { clauses.push("source = ?"); values.push(params.source) }
      if (params.sourceSessionId) { clauses.push("source_session_id = ?"); values.push(params.sourceSessionId) }
      if (params.category) { clauses.push("category = ?"); values.push(params.category) }
      if (params.correlationId) { clauses.push("correlation_id = ?"); values.push(params.correlationId) }
      if (params.kind === "foreground") clauses.push("foreground = 1")
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
      const rows = this.database.prepare(
        `SELECT id, work_session_id, source, category, title, description, state, foreground, started_at, completed_at, operation_id, request_id, invocation_id, execution_id, correlation_id
        FROM blobs ${where} ORDER BY started_at DESC, sequence_position DESC LIMIT ?`
      ).all(...values, limit + 1) as BlobDatabaseRow[]
      const hasMore = rows.length > limit
      const page = rows.slice(0, limit)
      const data = page.map((row) => this.mapBlobRow(row))
      const cursor = hasMore && page.length > 0 ? `blob:${page[page.length - 1].started_at}:${page[page.length - 1].id}` : null
      return { mode: data.length === 0 ? "empty" : "initial", revision, cursor, hasMore, data }
    }
    const clauses: string[] = []
    const values: unknown[] = []
    if (params.workSessionId) { clauses.push("work_session_id = ?"); values.push(params.workSessionId) }
    if (params.source) { clauses.push("source = ?"); values.push(params.source) }
    if (params.sourceSessionId) { clauses.push("source_session_id = ?"); values.push(params.sourceSessionId) }
    if (params.category) { clauses.push("category = ?"); values.push(params.category) }
    if (params.correlationId) { clauses.push("correlation_id = ?"); values.push(params.correlationId) }
    if (params.startSequence !== undefined) { clauses.push("sequence >= ?"); values.push(Math.floor(params.startSequence)) }
    if (params.endSequence !== undefined) { clauses.push("sequence <= ?"); values.push(Math.floor(params.endSequence)) }
    if (params.fromTimestamp !== undefined) { clauses.push("timestamp >= ?"); values.push(Math.floor(params.fromTimestamp)) }
    if (params.toTimestamp !== undefined) { clauses.push("timestamp <= ?"); values.push(Math.floor(params.toTimestamp)) }
    if (params.cursor) {
      const cursorSequence = Number(params.cursor.replace(/^event:/, ""))
      if (Number.isFinite(cursorSequence)) { clauses.push("sequence > ?"); values.push(cursorSequence) }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
    const rows = this.database.prepare(
      `SELECT payload_json FROM events ${where} ORDER BY timestamp ASC, sequence ASC LIMIT ?`
    ).all(...values, limit + 1) as Array<{ payload_json: string }>
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const data: UiFrameworkEnvelope[] = []
    for (const row of page) {
      try {
        data.push(JSON.parse(row.payload_json) as UiFrameworkEnvelope)
      } catch {
        data.push({ envelopeVersion: 1, id: "unavailable", workSessionId: params.workSessionId ?? "", sourceSessionId: params.sourceSessionId ?? "", source: params.source ?? "synthetic", sequence: 0, timestamp: 0, category: "payload.decode.failed", role: "notification", payload: { unavailable: true } })
      }
    }
    const cursor = hasMore && data.length > 0 ? `event:${data[data.length - 1].sequence}` : null
    return { mode: data.length === 0 ? "empty" : "initial", revision, cursor, hasMore, data }
  }
  private mapBlobRow(row: BlobDatabaseRow): SessionBlob {
    return {
      id: row.id, workSessionId: row.work_session_id, source: row.source, category: row.category,
      title: row.title, description: row.description, state: row.state, foreground: row.foreground === 1,
      startedAt: row.started_at, completedAt: row.completed_at, operationId: row.operation_id,
      requestId: row.request_id, invocationId: row.invocation_id, executionId: row.execution_id,
      correlationId: row.correlation_id
    }
  }

  private initializeSchema(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS journal_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        work_session_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        producer_id TEXT,
        category TEXT NOT NULL,
        role TEXT NOT NULL,
        lifecycle TEXT,
        operation_id TEXT,
        request_id TEXT,
        invocation_id TEXT,
        execution_id TEXT,
        correlation_id TEXT,
        title TEXT,
        description TEXT,
        payload_json TEXT NOT NULL,
        payload_bytes INTEGER NOT NULL,
        UNIQUE(work_session_id, source, source_session_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS events_chronological ON events(work_session_id, source, source_session_id, sequence);
      CREATE INDEX IF NOT EXISTS events_correlation ON events(correlation_id, sequence);
      CREATE INDEX IF NOT EXISTS events_operation ON events(operation_id, sequence);
      CREATE INDEX IF NOT EXISTS events_execution ON events(execution_id, sequence);
      -- Ordered reads: the bench view asks for the newest events, and the
      -- subscription evaluation asks for the oldest unstreamed ones. Without
      -- these, every read sorts the whole table over multi-kilobyte payloads.
      CREATE INDEX IF NOT EXISTS events_sequence ON events(sequence);
      CREATE INDEX IF NOT EXISTS events_time_sequence ON events(timestamp, sequence);

      CREATE TABLE IF NOT EXISTS blobs (
        id TEXT PRIMARY KEY,
        work_session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        source_session_id TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL,
        title TEXT,
        description TEXT,
        state TEXT NOT NULL,
        foreground INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        sequence_position INTEGER NOT NULL,
        operation_id TEXT,
        request_id TEXT,
        invocation_id TEXT,
        execution_id TEXT,
        correlation_id TEXT,
        producer_key TEXT
      );
      CREATE INDEX IF NOT EXISTS blobs_foreground ON blobs(work_session_id, foreground, started_at);
      CREATE INDEX IF NOT EXISTS blobs_correlations ON blobs(work_session_id, operation_id, execution_id, correlation_id);

      CREATE TABLE IF NOT EXISTS blob_events (
        blob_id TEXT NOT NULL REFERENCES blobs(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        PRIMARY KEY(blob_id, event_id)
      );

      CREATE TABLE IF NOT EXISTS recovery_state (
        work_session_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        recovered_at INTEGER,
        interrupted_blob_count INTEGER NOT NULL DEFAULT 0,
        detail TEXT
      );
    `)
    this.ensureBlobSourceSessionColumn()
  }

  private ensureBlobSourceSessionColumn(): void {
    const columns = this.database.prepare("PRAGMA table_info(blobs)").all() as Array<{ name: string }>
    if (!columns.some((column) => column.name === "source_session_id")) {
      this.database.exec("ALTER TABLE blobs ADD COLUMN source_session_id TEXT NOT NULL DEFAULT ''")
    }
  }

  private enqueue(envelope: UiFrameworkEnvelope): void {
    if (this.closed) return
    if (this.queue.length >= this.maxQueueDepth) {
      this.queue.shift()
      this.unrecordedEventCount++
    }
    this.queue.push(envelope)
    this.peakQueueDepth = Math.max(this.peakQueueDepth, this.queue.length)
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, this.flushIntervalMs)
  }

  private flushRemaining(): void {
    while (!this.closed && this.queue.length > 0) {
      if (this.flush() === 0) break
    }
  }

  private writeEnvelope(envelope: UiFrameworkEnvelope): void {
    let payloadJson = "null"
    try {
      payloadJson = JSON.stringify(envelope) ?? "null"
    } catch {
      payloadJson = JSON.stringify({ unavailable: "payload serialization failed" })
    }
    const payloadBytes = Buffer.byteLength(payloadJson, "utf8")
    this.database.prepare(`
      INSERT OR IGNORE INTO events (
        id, work_session_id, source_session_id, source, sequence, timestamp, producer_id,
        category, role, lifecycle, operation_id, request_id, invocation_id, execution_id,
        correlation_id, title, description, payload_json, payload_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      envelope.id, envelope.workSessionId, envelope.sourceSessionId, envelope.source, envelope.sequence,
      envelope.timestamp, envelope.producerId ?? null, envelope.category, envelope.role,
      envelope.lifecycle ?? null, envelope.operationId ?? null, envelope.requestId ?? null,
      envelope.invocationId ?? null, envelope.executionId ?? null, envelope.correlationId ?? null,
      envelope.title ?? null, envelope.description ?? null, payloadJson, payloadBytes
    )

    const blob = this.associateBlob(envelope)
    if (blob) {
      this.database.prepare("INSERT OR IGNORE INTO blob_events (blob_id, event_id) VALUES (?, ?)").run(blob.id, envelope.id)
    }
    this.subscriptionRevision++
    this.database.prepare("INSERT OR REPLACE INTO journal_meta (key, value) VALUES ('reactive_revision', ?)").run(String(this.subscriptionRevision))
    this.scheduleSubscriptionEvaluation()
  }

  private associateBlob(envelope: UiFrameworkEnvelope): SessionBlob | null {
    const existing = this.findBlob(envelope)
    if (existing) {
      const terminal = envelope.lifecycle === "completed" || envelope.lifecycle === "cancelled" || envelope.lifecycle === "failed"
      const correction = envelope.lifecycle === "corrected"
      const foregroundTransition = !terminal && (envelope.role === "fragment" || envelope.role === "notification" || envelope.role === "lifecycle")
      const state = terminal
        ? envelope.lifecycle === "completed" ? "completed" : envelope.lifecycle === "cancelled" ? "cancelled" : "failed"
        : correction ? "corrected" : existing.state
      if (foregroundTransition) {
        this.database.prepare("UPDATE blobs SET foreground = 0 WHERE work_session_id = ? AND source = ? AND source_session_id = ? AND foreground = 1").run(envelope.workSessionId, envelope.source, envelope.sourceSessionId)
      }
      this.database.prepare(`
        UPDATE blobs SET title = COALESCE(?, title), description = COALESCE(?, description),
          state = ?, foreground = CASE WHEN ? = 1 THEN 1 ELSE foreground END,
          completed_at = CASE WHEN ? = 1 THEN ? ELSE completed_at END
        WHERE id = ?
      `).run(envelope.title ?? null, envelope.description ?? null, state, foregroundTransition ? 1 : 0, terminal ? 1 : 0, terminal ? envelope.timestamp : null, existing.id)
      return this.readBlob(existing.id)
    }

    const foregroundTransition = envelope.role === "fragment" || envelope.role === "notification" || envelope.role === "lifecycle"
    const state = envelope.lifecycle === "completed" ? "completed"
      : envelope.lifecycle === "cancelled" ? "cancelled"
      : envelope.lifecycle === "failed" ? "failed"
      : envelope.lifecycle === "corrected" ? "corrected" : "active"
    const blobId = `blob-${envelope.workSessionId}-${envelope.source}-${envelope.sourceSessionId}-${envelope.operationId ?? envelope.executionId ?? envelope.requestId ?? envelope.correlationId ?? envelope.producerId ?? envelope.id}`
    const position = (this.database.prepare("SELECT COALESCE(MAX(sequence_position), 0) + 1 AS position FROM blobs").get() as { position: number }).position

    if (foregroundTransition) {
      this.database.prepare("UPDATE blobs SET foreground = 0 WHERE work_session_id = ? AND source = ? AND source_session_id = ? AND foreground = 1").run(envelope.workSessionId, envelope.source, envelope.sourceSessionId)
    }

    this.database.prepare(`
      INSERT OR IGNORE INTO blobs (
        id, work_session_id, source, source_session_id, category, title, description, state, foreground,
        started_at, completed_at, sequence_position, operation_id, request_id, invocation_id,
        execution_id, correlation_id, producer_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      blobId, envelope.workSessionId, envelope.source, envelope.sourceSessionId, envelope.category, envelope.title ?? null,
      envelope.description ?? null, state, foregroundTransition ? 1 : 0, envelope.timestamp,
      state === "completed" || state === "cancelled" || state === "failed" ? envelope.timestamp : null,
      position, envelope.operationId ?? null, envelope.requestId ?? null, envelope.invocationId ?? null,
      envelope.executionId ?? null, envelope.correlationId ?? null,
      envelope.producerId
        ? `${envelope.source}:${envelope.sourceSessionId}:${envelope.producerId}`
        : `${envelope.source}:${envelope.sourceSessionId}:${envelope.category}:${envelope.operationId ?? envelope.executionId ?? envelope.requestId ?? envelope.correlationId ?? envelope.id}`
    )
    return this.readBlob(blobId)
  }

  private findBlob(envelope: UiFrameworkEnvelope): SessionBlob | null {
    const candidates: Array<[string, string | undefined]> = [
      ["operation_id", envelope.operationId], ["execution_id", envelope.executionId],
      ["request_id", envelope.requestId], ["correlation_id", envelope.correlationId]
    ]
    for (const [column, value] of candidates) {
      if (!value) continue
      const row = this.database.prepare(`SELECT id FROM blobs WHERE work_session_id = ? AND source = ? AND source_session_id = ? AND ${column} = ? AND state NOT IN ('completed','cancelled','failed','interrupted') ORDER BY started_at DESC, sequence_position DESC LIMIT 1`).get(envelope.workSessionId, envelope.source, envelope.sourceSessionId, value) as { id: string } | undefined
      if (row) return this.readBlob(row.id)
    }
    if (envelope.producerId) {
      const row = this.database.prepare(`SELECT id FROM blobs WHERE work_session_id = ? AND source = ? AND source_session_id = ? AND producer_key = ? AND state NOT IN ('completed','cancelled','failed','interrupted') ORDER BY started_at DESC, sequence_position DESC LIMIT 1`).get(envelope.workSessionId, envelope.source, envelope.sourceSessionId, `${envelope.source}:${envelope.sourceSessionId}:${envelope.producerId}`) as { id: string } | undefined
      if (row) return this.readBlob(row.id)
    }
    return null
  }


  private readBlob(id: string): SessionBlob | null {
    const row = this.database.prepare(`
      SELECT id, work_session_id, source, category, title, description, state, foreground,
             started_at, completed_at, operation_id, request_id, invocation_id, execution_id, correlation_id
      FROM blobs WHERE id = ?
    `).get(id) as BlobDatabaseRow | undefined
    if (!row) return null
    return {
      id: row.id,
      workSessionId: row.work_session_id,
      source: row.source,
      category: row.category,
      title: row.title,
      description: row.description,
      state: row.state,
      foreground: row.foreground === 1,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      operationId: row.operation_id,
      requestId: row.request_id,
      invocationId: row.invocation_id,
      executionId: row.execution_id,
      correlationId: row.correlation_id
    }
  }

  private recover(workSessionId: string): void {
    const existing = this.database.prepare("SELECT value FROM journal_meta WHERE key = 'active_work_session'").get() as { value: string } | undefined
    this.database.prepare("INSERT OR REPLACE INTO journal_meta (key, value) VALUES ('active_work_session', ?)").run(workSessionId)
    const result = this.database.prepare(`
      UPDATE blobs SET state = 'interrupted', foreground = 0, completed_at = NULL
      WHERE work_session_id = ? AND state IN ('active','corrected')
    `).run(workSessionId)
    this.recoveryInterruptedBlobCount = result.changes
    this.database.prepare(`
      INSERT OR REPLACE INTO recovery_state (work_session_id, status, recovered_at, interrupted_blob_count, detail)
      VALUES (?, 'recovered', ?, ?, ?)
    `).run(workSessionId, Date.now(), result.changes, existing ? "existing journal reopened" : "new journal opened")
  }

  private databaseSizeBytes(): number {
    let total = 0
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        total += fs.statSync(`${this.database.name}${suffix}`).size
      } catch (error) {
        void error
      }
    }
    return total
  }
}
