import { randomUUID } from "node:crypto"

import type { ToolArguments } from "./arguments"
import type { ToolCall } from "./protocol"

export type RepairInvocationStatus = "failed_validation" | "executed" | "executing" | "unknown"

export interface RetainedToolInvocation {
  id: string
  originalCall: ToolCall
  originalArguments: ToolArguments
  effectiveArguments: ToolArguments
  status: RepairInvocationStatus
  createdAt: number
  repairedCallIds: string[]
  repairs: Array<{ callId: string; corrections: Record<string, unknown>; arguments: ToolArguments; at: number }>
  provenance: { originalCallId: string; repairedCallIds: string[] }
  batchKey?: string
}

export interface ToolCallRepairOptions {
  ttlMs?: number
  maxEntries?: number
  maxArgumentBytes?: number
}

const cloneArguments = (args: ToolArguments): ToolArguments =>
  JSON.parse(JSON.stringify(args)) as ToolArguments

const parsePath = (path: string): Array<string | number> | undefined => 
{
  if (!/^[A-Za-z_][A-Za-z0-9_.[\]-]*$/.test(path)) return undefined
  const result: Array<string | number> = []
  let index = 0
  let name = ""
  for (; index < path.length; index++) 
{
    const char = path[index]
    if (char === "." || char === "[") break
    name += char
  }
  if (!name) return undefined
  result.push(name)
  while (index < path.length) 
{
    if (path[index] === ".") 
{
      index++
      name = ""
      while (index < path.length && path[index] !== "." && path[index] !== "[") name += path[index++]
      if (!name) return undefined
      result.push(name)
    }
 else if (path[index] === "[") 
{
      const end = path.indexOf("]", index)
      if (end < 0) return undefined
      const inside = path.slice(index + 1, end)
      if (!/^(0|[1-9][0-9]*)$/.test(inside)) return undefined
      result.push(Number(inside))
      index = end + 1
    }
 else 
{
      return undefined
    }
  }
  return result
}

const setPath = (root: ToolArguments, path: string, value: unknown): { ok: true } | { ok: false; error: string } => 
{
  const parts = parsePath(path)
  if (!parts) return { ok: false, error: `Invalid repair path "${path}". Use paths such as edits[0].operation.` }
  let cursor: unknown = root
  for (let index = 0; index < parts.length - 1; index++) 
{
    const part = parts[index]
    if (typeof part === "number") 
{
      if (!Array.isArray(cursor) || !Object.prototype.hasOwnProperty.call(cursor, String(part))) 
{
        return { ok: false, error: `Invalid repair path "${path}": edits or an array index does not exist in the retained invocation.` }
      }
      cursor = cursor[part]
    }
 else 
{
      if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) 
{
        return { ok: false, error: `Invalid repair path "${path}": "${part}" is not a traversable argument field.` }
      }
      const record = cursor as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(record, part) && typeof record[part] !== "object") 
{
        if (typeof cursor === "object") record[part] = {}
      }
      cursor = record[part]
    }
  }
  const final = parts[parts.length - 1]
  if (typeof final === "number") 
{
    if (!Array.isArray(cursor)) return { ok: false, error: `Invalid repair path "${path}": the final segment is not an array index.` }
    cursor[final] = value
  }
 else 
{
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) 
{
      return { ok: false, error: `Invalid repair path "${path}": the final field is not in an operation object.` }
    }
    (cursor as Record<string, unknown>)[final] = value
  }
  return { ok: true }
}

export class ToolCallRepairRegistry 
{
  private readonly retained = new Map<string, RetainedToolInvocation>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly maxArgumentBytes: number
  private retainedArgumentBytes = 0
  private readonly batchSequences = new Map<string, number>()
  private nextBatchSequence = 0
  constructor(options: number | ToolCallRepairOptions = {}) 
{
    const normalized = typeof options === "number" ? { ttlMs: options } : options
    this.ttlMs = normalized.ttlMs ?? 30 * 60 * 1000
    this.maxEntries = normalized.maxEntries ?? 200
    this.maxArgumentBytes = normalized.maxArgumentBytes ?? 16 * 1024 * 1024
  }

  private argumentBytes(record: RetainedToolInvocation): number 
{
    try 
{
      return JSON.stringify(record.originalArguments).length +
        JSON.stringify(record.effectiveArguments).length +
        JSON.stringify(record.repairs).length
    }
 catch 
{
      return 0
    }
  }

  private purgeExpired(): void 
{
    const now = Date.now()
    for (const [id, record] of this.retained) 
{
      if (now - record.createdAt > this.ttlMs) this.retained.delete(id)
    }
  }

  private ensureBatchSequence(batchKey?: string): number | undefined 
{
    if (!batchKey) return undefined
    let sequence = this.batchSequences.get(batchKey)
    if (sequence === undefined) 
{
      sequence = ++this.nextBatchSequence
      this.batchSequences.set(batchKey, sequence)
    }
    return sequence
  }

  private enforceLimits(): void 
{
    while (this.retained.size > this.maxEntries) 
{
      const oldest = this.retained.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.retained.delete(oldest)
    }
    this.retainedArgumentBytes = [...this.retained.values()].reduce((sum, record) => sum + this.argumentBytes(record), 0)
    while (this.retainedArgumentBytes > this.maxArgumentBytes) 
{
      const oldest = this.retained.keys().next().value as string | undefined
      if (oldest === undefined) break
      const record = this.retained.get(oldest)
      if (record) this.retainedArgumentBytes -= this.argumentBytes(record)
      this.retained.delete(oldest)
    }
  }

  retain(call: ToolCall, preferredId?: string, batchKey?: string): RetainedToolInvocation 
{
    this.purgeExpired()
    const existing = preferredId ? this.retained.get(preferredId) : undefined
    if (existing) 
{
      existing.status = "unknown"
      if (batchKey) existing.batchKey = batchKey
      this.ensureBatchSequence(batchKey)
      return existing
    }
    const id = preferredId?.trim() || `repair-call-${randomUUID()}`
    const args = cloneArguments(call.args)
    const retained: RetainedToolInvocation = {
      id,
      originalCall: { name: call.name, args },
      originalArguments: args,
      effectiveArguments: cloneArguments(args),
      status: "unknown",
      createdAt: Date.now(),
      repairedCallIds: [],
      repairs: [],
      provenance: { originalCallId: id, repairedCallIds: [] },
      batchKey
    }
    retained.originalCall.args = retained.originalArguments
    this.ensureBatchSequence(batchKey)
    this.retained.set(id, retained)
    this.enforceLimits()
    if (!this.retained.has(id)) 
{
      return retained
    }
    return retained
  }

  mark(id: string, status: RepairInvocationStatus): void 
{
    const record = this.retained.get(id)
    if (record) record.status = status
  }

  markBatch(id: string, batchKey: string): void 
{
    const record = this.retained.get(id)
    if (record) record.batchKey = batchKey
    this.ensureBatchSequence(batchKey)
  }

  completeSuccess(id: string, batchKey: string, consume = false): void 
{
    this.ensureBatchSequence(batchKey)
    const currentSequence = this.batchSequences.get(batchKey)
    const record = this.retained.get(id)
    if (record) 
{
      record.status = "executed"
      record.batchKey = batchKey
      if (consume) 
{
        record.effectiveArguments = {}
        record.repairs = []
      }
    }
    for (const [retainedId, retained] of this.retained) 
{
      if (retainedId === id) continue
      if (retained.status !== "failed_validation") continue
      if (!retained.batchKey) continue
      const retainedSequence = this.batchSequences.get(retained.batchKey)
      if (currentSequence !== undefined && retainedSequence !== undefined && retainedSequence < currentSequence) 
{
        this.retained.delete(retainedId)
      }
    }
    this.enforceLimits()
  }

  invalidateAll(): void 
{
    this.retained.clear()
    this.batchSequences.clear()
    this.nextBatchSequence = 0
    this.retainedArgumentBytes = 0
  }

  release(id: string): void 
{
    const record = this.retained.get(id)
    if (!record) return
    record.effectiveArguments = {}
    record.repairs = []
    record.status = "executed"
    this.enforceLimits()
  }

  retainedBytes(): number 
{
    this.purgeExpired()
    this.retainedArgumentBytes = [...this.retained.values()].reduce((sum, record) => sum + this.argumentBytes(record), 0)
    return this.retainedArgumentBytes
  }

  get(id: string): RetainedToolInvocation | undefined 
{
    const record = this.retained.get(id)
    if (!record) return undefined
    if (Date.now() - record.createdAt > this.ttlMs) 
{
      this.retained.delete(id)
      return undefined
    }
    return record
  }

  repair(id: string, corrections: unknown): { call: ToolCall; repairedCallId: string; originalCallId: string } | { error: string } 
{
    const record = this.get(id)
    if (!record) return { error: `Unknown or expired repair_call_id "${id}". The complete original invocation may no longer be available; send the call again.` }
    const status: RepairInvocationStatus = record.status
    if (status === "executed") return { error: `Invocation "${id}" already executed. It cannot be repaired without repeating a possible side effect; send a fresh call only if the operation should be attempted again.` }
    if (status === "executing") return { error: `Invocation "${id}" is currently executing or its execution status is unavailable. Refusing repair to prevent duplicate side effects.` }
    if (status !== "failed_validation") return { error: `Invocation "${id}" is not currently repairable. The immediate recovery sequence has ended; call the original tool again.` }
    if (!corrections || typeof corrections !== "object" || Array.isArray(corrections)) 
{
      return { error: "corrections must be a JSON object mapping retained argument paths to replacement values." }
    }
    const candidate = cloneArguments(record.effectiveArguments)
    for (const [path, value] of Object.entries(corrections as Record<string, unknown>)) 
{
      const applied = setPath(candidate, path, value)
      if (!applied.ok) return applied
    }
    const repairedCallId = `repair-call-${randomUUID()}`
    record.effectiveArguments = candidate
    record.status = "unknown"
    record.repairedCallIds.push(repairedCallId)
    record.provenance.repairedCallIds.push(repairedCallId)
    record.repairs.push({ callId: repairedCallId, corrections: cloneArguments(corrections as ToolArguments), arguments: cloneArguments(candidate), at: Date.now() })
    return {
      call: { name: record.originalCall.name, args: cloneArguments(candidate) },
      repairedCallId,
      originalCallId: record.id
    }
  }

  snapshot(id: string): RetainedToolInvocation | undefined 
{
    const record = this.get(id)
    if (!record) return undefined
    return JSON.parse(JSON.stringify(record)) as RetainedToolInvocation
  }
}
