import type {
  EngineExecutionRecord,
  EngineOutputPage,
  ExecutionId,
  ExecutionLifecycleEvent,
  OutputChunk,
  OutputStream
} from "../../common/managed-command-contract"
import type { ExecutionState } from "../../common/types"

const utf8Prefix = (bytes: Buffer): Buffer =>
{
  let end = bytes.length
  while (end > 0)
  {
    try
{
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end))
      return bytes.subarray(0, end)
    }
 catch
{
      end -= 1
    }
  }
  return Buffer.alloc(0)
}

export class ExecutionRegistry 
{
  private readonly records = new Map<ExecutionId, EngineExecutionRecord>()
  private readonly chunks = new Map<ExecutionId, Map<OutputStream, OutputChunk[]>>()
  private readonly listeners = new Set<(event: ExecutionLifecycleEvent) => void>()
  private readonly terminalStates = new Set<ExecutionState>(["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"])
  private readonly terminalEventsEmitted = new Set<ExecutionId>()
  private sequenceByExecution = new Map<ExecutionId, number>()

  accept(record: EngineExecutionRecord): void 
{
    this.records.set(record.executionId, record)
  }

  get(executionId: ExecutionId): EngineExecutionRecord | undefined 
{
    return this.records.get(executionId)
  }

  update(executionId: ExecutionId, patch: Partial<EngineExecutionRecord>): EngineExecutionRecord 
{
    const current = this.records.get(executionId)
    if (!current) throw new Error(`Unknown execution ${executionId}`)
    if (this.terminalStates.has(current.state)) 
{
      if (!patch.state || patch.state === current.state) return current
      return current
    }
    if (this.terminalStates.has(current.state) && patch.state && patch.state !== current.state) 
{
      throw new Error(`Terminal execution state is immutable: ${executionId}`)
    }
    const updated = { ...current, ...patch }
    this.records.set(executionId, updated)
    return updated
  }

  subscribe(listener: (event: ExecutionLifecycleEvent) => void): () => void 
{
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit(event: ExecutionLifecycleEvent): void 
{
    const current = this.records.get(event.executionId)
    if (!current) return
    const terminalEvent = ["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"].includes(event.type)
    if (terminalEvent) 
{
      if (this.terminalEventsEmitted.has(event.executionId)) return
      if (!this.terminalStates.has(current.state)) return
      this.terminalEventsEmitted.add(event.executionId)
    }
 else if (this.terminalStates.has(current.state) && event.type !== "output") 
{
      return
    }
    this.listeners.forEach(listener => listener(event))
  }

  appendChunk(chunk: OutputChunk): void 
{
    let streams = this.chunks.get(chunk.executionId)
    if (!streams) 
{
      streams = new Map()
      this.chunks.set(chunk.executionId, streams)
    }
    const chunks = streams.get(chunk.stream) ?? []
    chunks.push(chunk)
    streams.set(chunk.stream, chunks)
  }

  read(executionId: ExecutionId, cursor?: { stdout?: number; stderr?: number; terminal?: number }, limit?: number): EngineOutputPage 
{
    const record = this.records.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    const streams: OutputStream[] = ["stdout", "stderr", "terminal"]
    const selected: OutputChunk[] = []
    const nextCursor = { stdout: cursor?.stdout ?? 0, stderr: cursor?.stderr ?? 0, terminal: cursor?.terminal ?? 0 }
    for (const stream of streams) 
{
      const chunks = this.chunks.get(executionId)?.get(stream) ?? []
      const offset = cursor?.[stream] ?? 0
      for (const chunk of chunks) 
{
        const chunkEnd = chunk.byteOffset + chunk.byteLength
        if (chunkEnd > offset) selected.push(chunk)
      }
    }
    selected.sort((a, b) => a.sequence - b.sequence)
    const returned = limit ? selected.slice(0, limit) : selected
    const pagedChunks: OutputChunk[] = []
    for (const chunk of returned) 
{
      const stream = chunk.stream
      const offset = cursor?.[stream] ?? 0
      const localStart = Math.max(0, offset - chunk.byteOffset)
      const slicedBytes = chunk.bytes.slice(localStart)
      if (slicedBytes.length === 0) continue
      const slicedOffset = chunk.byteOffset + localStart
      pagedChunks.push({
        ...chunk,
        byteOffset: slicedOffset,
        byteLength: slicedBytes.length,
        bytes: slicedBytes,
        text: Buffer.from(slicedBytes).toString("utf8")
      })
      nextCursor[stream] = Math.max(nextCursor[stream], slicedOffset + slicedBytes.length)
    }
    return {
      executionId,
      state: record.state,
      chunks: pagedChunks,
      nextCursor,
      capturedComplete: record.capturedComplete
    }
  }

  readBytes(
    executionId: ExecutionId,
    cursor?: { stdout?: number; stderr?: number; terminal?: number },
    byteLimit = 5000
  ): EngineOutputPage
{
    const record = this.records.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    const streams: OutputStream[] = ["stdout", "stderr", "terminal"]
    const nextCursor = { stdout: cursor?.stdout ?? 0, stderr: cursor?.stderr ?? 0, terminal: cursor?.terminal ?? 0 }
    const pagedChunks: OutputChunk[] = []
    let remaining = Math.max(1, Math.min(byteLimit, 64 * 1024))
    for (const stream of streams)
{
      if (remaining <= 0) break
      const chunks = this.chunks.get(executionId)?.get(stream) ?? []
      const offset = cursor?.[stream] ?? 0
      for (const chunk of chunks)
{
        const chunkEnd = chunk.byteOffset + chunk.byteLength
        if (chunkEnd <= offset) continue
        const localStart = Math.max(0, offset - chunk.byteOffset)
        const available = chunk.bytes.slice(localStart)
        if (available.length === 0) continue
        const sliced = utf8Prefix(Buffer.from(available.slice(0, remaining)))
        const slicedOffset = chunk.byteOffset + localStart
        pagedChunks.push({
          ...chunk,
          byteOffset: slicedOffset,
          byteLength: sliced.length,
          bytes: sliced,
          text: Buffer.from(sliced).toString("utf8")
        })
        nextCursor[stream] = Math.max(nextCursor[stream], slicedOffset + sliced.length)
        remaining -= sliced.length
        if (remaining <= 0) break
      }
    }
    return {
      executionId,
      state: record.state,
      chunks: pagedChunks,
      nextCursor,
      capturedComplete: record.capturedComplete
    }
  }

  searchOutput(
    executionId: ExecutionId,
    query: string,
    mode: "literal" | "regex",
    stream: "stdout" | "stderr" | "terminal",
    cursor = 0,
    limit = 100
  ): {
    executionId: ExecutionId
    state: EngineExecutionRecord["state"]
    matches: Array<{ stream: "stdout" | "stderr" | "terminal"; byteOffset: number; byteLength: number; text: string; line?: number }>
    nextCursor: number
    matchCount: number
  }
{
    const record = this.records.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    const bytes = (this.chunks.get(executionId)?.get(stream) ?? [])
      .filter((chunk) => chunk.byteOffset + chunk.byteLength > cursor)
      .sort((left, right) => left.byteOffset - right.byteOffset)
      .reduce((combined, chunk) => Buffer.concat([combined, chunk.bytes.slice(Math.max(0, cursor - chunk.byteOffset))]), Buffer.alloc(0))
    const text = bytes.toString("utf8")
    const pattern = mode === "regex" ? new RegExp(query, "g") : undefined
    const matches: Array<{ stream: "stdout" | "stderr" | "terminal"; byteOffset: number; byteLength: number; text: string; line?: number }> = []
    let nextCursor = cursor
    if (mode === "literal")
{
      let position = text.indexOf(query)
      while (position >= 0 && matches.length < Math.max(1, Math.min(limit, 1000)))
{
        const absolute = cursor + Buffer.byteLength(text.slice(0, position), "utf8")
        const preview = text.slice(position, position + query.length)
        const line = text.slice(0, position).split("\n").length
        matches.push({ stream, byteOffset: absolute, byteLength: Buffer.byteLength(preview, "utf8"), text: preview, line })
        nextCursor = absolute + Buffer.byteLength(preview, "utf8")
        position = text.indexOf(query, position + query.length)
      }
    }
 else
{
      let found: RegExpExecArray | null
      while ((found = pattern!.exec(text)) !== null && matches.length < Math.max(1, Math.min(limit, 1000)))
{
        const absolute = cursor + Buffer.byteLength(text.slice(0, found.index), "utf8")
        const preview = found[0]
        const line = text.slice(0, found.index).split("\n").length
        matches.push({ stream, byteOffset: absolute, byteLength: Buffer.byteLength(preview, "utf8"), text: preview, line })
        nextCursor = absolute + Buffer.byteLength(preview, "utf8")
        if (found[0].length === 0) pattern!.lastIndex++
      }
    }
    return { executionId, state: record.state, matches, nextCursor, matchCount: matches.length }
  }

  nextEventSequence(executionId: ExecutionId): number 
{
    const next = (this.sequenceByExecution.get(executionId) ?? 0) + 1
    this.sequenceByExecution.set(executionId, next)
    return next
  }
}
