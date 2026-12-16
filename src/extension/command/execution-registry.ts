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
  private readonly streamPositions = new Map<string, number>()

  private positionKey(executionId: ExecutionId, stream: OutputStream, readerId: string): string {
    return `${executionId}:${stream}:${readerId}`
  }

  private combinedChunks(executionId: ExecutionId): OutputChunk[] {
    const streams = this.chunks.get(executionId)
    if (!streams) return []
    const combined = [...(streams.get("stdout") ?? []), ...(streams.get("stderr") ?? [])]
      .sort((left, right) => {
        const at = Date.parse(left.receivedAt) - Date.parse(right.receivedAt)
        return at !== 0 ? at : left.sequence - right.sequence
      })
    let offset = 0
    return combined.map(chunk => {
      const virtual = { ...chunk, stream: "terminal" as const, byteOffset: offset, byteLength: chunk.byteLength }
      offset += chunk.byteLength
      return virtual
    })
  }
  

  seek(executionId: ExecutionId, stream: OutputStream, offset: number, origin: "SEEK_SET" | "SEEK_CUR" | "SEEK_END", readerId = "default"): number {
    const record = this.records.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    if (!Number.isInteger(offset)) throw new Error("SEEK offset must be an integer byte position")
    const key = this.positionKey(executionId, stream, readerId)
    const size = stream === "terminal" ? this.combinedChunks(executionId).reduce((sum, chunk) => sum + chunk.byteLength, 0) : Math.max(record.capturedBytes[stream], (this.chunks.get(executionId)?.get(stream) ?? []).reduce((end, chunk) => Math.max(end, chunk.byteOffset + chunk.byteLength), 0))
    const current = this.streamPositions.get(key) ?? 0
    const next = origin === "SEEK_SET" ? offset
      : origin === "SEEK_CUR" ? current + offset
      : size + offset
    if (next < 0) throw new Error("SEEK position must not be negative")
    this.streamPositions.set(key, next)
    return next
  }

  tell(executionId: ExecutionId, stream: OutputStream, readerId = "default"): number {
    return this.streamPositions.get(this.positionKey(executionId, stream, readerId)) ?? 0
  }

  readPosition(executionId: ExecutionId, stream: OutputStream, byteLimit: number, readerId = "default"): {
    executionId: ExecutionId
    state: EngineExecutionRecord["state"]
    stream: OutputStream
    text: string
    bytesRead: number
    position: number
    captureComplete: import("../../common/types").CaptureCompleteness
    deliveredComplete: boolean
    availableBytes: number
  } {
    const record = this.records.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    const key = this.positionKey(executionId, stream, readerId)
    const position = this.streamPositions.get(key) ?? 0
    const available = stream === "terminal"
      ? this.combinedChunks(executionId).reduce((sum, chunk) => sum + chunk.byteLength, 0)
      : Math.max(record.capturedBytes[stream], (this.chunks.get(executionId)?.get(stream) ?? []).reduce((end, chunk) => Math.max(end, chunk.byteOffset + chunk.byteLength), 0))
    const limit = Math.max(0, Math.min(Math.trunc(byteLimit), 64 * 1024))
    const remaining = Math.max(0, available - position)
    const take = Math.min(limit, remaining)
    const data = this.readBytesAt(executionId, stream, position, take)
    const next = position + data.length
    this.streamPositions.set(key, next)
    return {
      executionId,
      state: record.state,
      stream,
      text: data.toString("utf8"),
      bytesRead: data.length,
      position: next,
      captureComplete: record.capturedComplete,
      deliveredComplete: next >= available,
      availableBytes: available
    }
  }

  private readBytesAt(executionId: ExecutionId, stream: OutputStream, position: number, limit: number): Buffer {
    if (limit <= 0) return Buffer.alloc(0)
    const chunks = stream === "terminal"
      ? this.combinedChunks(executionId)
      : this.chunks.get(executionId)?.get(stream) ?? []
    const selected: Buffer[] = []
    let remaining = limit
    for (const chunk of chunks) {
      if (remaining <= 0) break
      const chunkEnd = chunk.byteOffset + chunk.byteLength
      if (chunkEnd <= position) continue
      const localStart = Math.max(0, position - chunk.byteOffset)
      const slice = chunk.bytes.slice(localStart, localStart + remaining)
      if (slice.length) selected.push(Buffer.from(slice))
      remaining -= slice.length
    }
    return utf8Prefix(Buffer.concat(selected))
  }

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
    const deliveredComplete = streams.every((stream) => 
    {
      const captured = record.capturedBytes[stream]
      return nextCursor[stream] >= captured
    })
    const deliveredBytes = pagedChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    const availableBytes = streams.reduce((sum, stream) => sum + record.capturedBytes[stream], 0)
    return {
      executionId,
      state: record.state,
      chunks: pagedChunks,
      nextCursor,
      capturedComplete: record.capturedComplete,
      deliveredComplete,
      deliveredBytes,
      availableBytes
    }
  }

  searchOutput(
    executionId: ExecutionId,
    query: string,
    mode: "literal" | "regex",
    stream: "stdout" | "stderr" | "terminal",
    limit = 100
  ): {
    executionId: ExecutionId
    state: EngineExecutionRecord["state"]
    matches: Array<{ stream: "stdout" | "stderr" | "terminal"; byteOffset: number; byteLength: number; text: string; line?: number }>
    matchCount: number
    deliveredComplete: boolean
    hasMore: boolean
  } {
    const record = this.records.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    const streamChunks = stream === "terminal"
      ? this.combinedChunks(executionId)
      : (this.chunks.get(executionId)?.get(stream) ?? []).sort((left, right) => left.byteOffset - right.byteOffset)
    const streamEnd = streamChunks.reduce((end, chunk) => Math.max(end, chunk.byteOffset + chunk.byteLength), 0)
    const bytes = Buffer.alloc(streamEnd)
    for (const chunk of streamChunks)
      Buffer.from(chunk.bytes).copy(bytes, chunk.byteOffset)
    const text = bytes.toString("utf8")
    const pattern = mode === "regex" ? new RegExp(query, "g") : undefined
    const matches: Array<{ stream: "stdout" | "stderr" | "terminal"; byteOffset: number; byteLength: number; text: string; line?: number }> = []
    const maxMatches = Math.max(1, Math.min(limit, 1000))
    let lineStart = 0
    let relativeLine = 0
    for (const rawLine of text.split("\n")) {
      if (matches.length >= maxMatches) break
      const lineText = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
      let matched = false
      if (mode === "literal")
        matched = lineText.includes(query)
      else {
        pattern!.lastIndex = 0
        matched = pattern!.test(lineText)
      }
      if (matched) {
        matches.push({
          stream,
          byteOffset: lineStart,
          byteLength: Buffer.byteLength(lineText, "utf8"),
          text: lineText,
          line: relativeLine + 1
        })
      }
      lineStart += Buffer.byteLength(rawLine, "utf8") + (lineStart + Buffer.byteLength(rawLine, "utf8") < bytes.length ? 1 : 0)
      relativeLine++
    }
    let totalMatches = matches.length
    if (mode === "literal")
      totalMatches = text.split("\n").filter((line) => line.includes(query)).length
    else {
      pattern!.lastIndex = 0
      totalMatches = text.split("\n").filter((line) => {
        pattern!.lastIndex = 0
        return pattern!.test(line)
      }).length
    }
    const deliveredComplete = totalMatches <= maxMatches
    return { executionId, state: record.state, matches, matchCount: matches.length, deliveredComplete, hasMore: !deliveredComplete }
  }

  nextEventSequence(executionId: ExecutionId): number 
{
    const next = (this.sequenceByExecution.get(executionId) ?? 0) + 1
    this.sequenceByExecution.set(executionId, next)
    return next
  }
}
