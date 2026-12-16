import fs from "node:fs"
import path from "node:path"
import BetterSqlite from "better-sqlite3"

import type { TodoWriteRequest } from "../todos/types"
import type { TodoRepository } from "../todos/repository"

export interface LegacyToolResultCandidate {
  callId: string
  turnId: string
  bytes: Buffer
}

const provedCallIds = (rows: Array<{ parts: string }>): Set<string> => 
{
  const proved = new Set<string>()
  for (const row of rows)
  {
    try
    {
      const parts = JSON.parse(row.parts) as unknown
      if (!Array.isArray(parts)) continue
      for (const part of parts)
      {
        if (typeof part !== "object" || part === null) continue
        const kind = (part as { kind?: unknown }).kind
        const callId = (part as { toolCallId?: unknown }).toolCallId
        if (kind === "toolCall" && typeof callId === "string" && callId.trim()) proved.add(callId.trim())
      }
    }
    catch
    {
      continue
    }
  }
  return proved
}

export const legacyToolResultCandidates = (sessionDataRoot: string): LegacyToolResultCandidate[] => 
{
  if (!fs.existsSync(sessionDataRoot)) return []
  const candidates = new Map<string, LegacyToolResultCandidate>()
  for (const directory of fs.readdirSync(sessionDataRoot, { withFileTypes: true }))
  {
    if (!directory.isDirectory()) continue
    const databasePath = path.join(sessionDataRoot, directory.name, "session.db")
    if (!fs.existsSync(databasePath)) continue
    let database: BetterSqlite.Database | undefined
    try
    {
      database = new BetterSqlite(databasePath, { readonly: true, fileMustExist: true })
      const table = database.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'terminal_outputs'").get() as { present?: number } | undefined
      const responseTable = database.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'assistant_response_parts'").get() as { present?: number } | undefined
      if (!table || !responseTable) continue
      const proved = provedCallIds(database.prepare("SELECT parts FROM assistant_response_parts").all() as Array<{ parts: string }>)
      const rows = database.prepare("SELECT tool_call_id AS callId, turn_id AS turnId, output AS bytes FROM terminal_outputs").all() as Array<{ callId: string; turnId: string; bytes: Uint8Array }>
      for (const row of rows)
      {
        const callId = row.callId?.trim()
        if (!callId || !proved.has(callId)) continue
        const bytes = Buffer.from(row.bytes)
        const existing = candidates.get(callId)
        if (existing)
        {
          if (existing.turnId !== row.turnId || !existing.bytes.equals(bytes)) candidates.delete(callId)
          continue
        }
        candidates.set(callId, { callId, turnId: row.turnId, bytes })
      }
    }
    catch
    {
      continue
    }
    finally
    {
      database?.close()
    }
  }
  return [...candidates.values()]
}

export const registerLegacyToolResult = async (
  repository: TodoRepository,
  scope: TodoWriteRequest,
  candidate: LegacyToolResultCandidate
): Promise<string> =>
{
  const text = candidate.bytes.toString("utf8")
  const observation = await repository.recordToolObservation(scope, {
    toolName: "legacy_tool_result",
    arguments: {
      provider_call_id: candidate.callId,
      turn_id: candidate.turnId,
      provenance: "session_terminal_output"
    },
    output: text,
    evidenceOutput: text,
    failed: false,
    requestId: candidate.callId,
    executed: true,
    capture: {
      invocationId: candidate.callId,
      toolName: "legacy_tool_result",
      args: {
        provider_call_id: candidate.callId,
        turn_id: candidate.turnId,
        provenance: "session_terminal_output"
      },
      executed: true,
      status: "exited",
      captureMode: "pipes",
      streams: { terminal: candidate.bytes },
      chunks: [{ stream: "terminal", seq: 0, bytes: candidate.bytes, receivedAt: "" }],
      startedAt: "",
      capture: {
        originalBytes: candidate.bytes.length,
        capturedBytes: candidate.bytes.length,
        storedBytes: 0,
        redaction: "none",
        encoding: "bytes"
      }
    }
  })
  return observation.id
}

export const registerLegacyTranscriptSnapshot = async (
  repository: TodoRepository,
  scope: TodoWriteRequest,
  callId: string,
  text: string
): Promise<string> =>
{
  const bytes = Buffer.from(text, "utf8")
  const observation = await repository.recordToolObservation(scope, {
    toolName: "legacy_tool_transcript_snapshot",
    arguments: {
      provider_call_id: callId,
      provenance: "persisted_tool_transcript"
    },
    output: text,
    evidenceOutput: text,
    failed: false,
    requestId: callId,
    executed: true,
    capture: {
      invocationId: callId,
      toolName: "legacy_tool_transcript_snapshot",
      args: {
        provider_call_id: callId,
        provenance: "persisted_tool_transcript"
      },
      executed: true,
      status: "exited",
      captureMode: "not_applicable",
      streams: { terminal: bytes },
      chunks: [{ stream: "terminal", seq: 0, bytes, receivedAt: "" }],
      startedAt: "",
      capture: {
        originalBytes: bytes.length,
        capturedBytes: bytes.length,
        storedBytes: 0,
        redaction: "none",
        encoding: "utf8"
      }
    }
  })
  return observation.id
}
