/**
 * Stage 6's single-item favourite write (§4.5, design §7).
 *
 * One operation names exactly one observation UUID. There is no batch form here: a preference for two records
 * is two calls, and that cost is the point - each preference has to be decided for one record.
 *
 * What is stored is membership and the request that asked for it, and nothing else:
 * - a preference orders retention only. It never decides validity, permission or a storage outcome (Rule 5),
 *   so a stale record stays stale after it is marked and another project's record stays unreachable;
 * - the request id is the replay key. The same id for the same item and the same operation answers with the
 *   outcome recorded for it, even when that membership has since been released, so an exact retry writes
 *   nothing twice;
 * - the same id for a different item or operation refuses: that request already answered once;
 * - `unknown` means nothing answers this id, `denied` means something does that this call cannot change.
 *   They stay distinct internally, and neither names a project or a conversation it is not allowed to name (Rule 7);
 * - the observation row, its outcome and its bytes are never rewritten here, so an original record outlives
 *   every preference over it.
 */
import type { Database, SqliteFile } from "./sqlite"
import type { FavouriteOperation, FavouriteOutcome, FavouriteState } from "./types"

type SqlValue = string | number | bigint | Buffer | null

const read = <T>(database: Database, sql: string, values: SqlValue[] = []): T | undefined => database.prepare(sql).get(...values) as T | undefined
const execute = (database: Database, sql: string, values: SqlValue[] = []) => database.prepare(sql).run(...values)

/** The same request-id rule the repository applies to every mutation it takes. */
export const MAX_REQUEST_ID_CHARS = 200

/** One UUID as it was sent. A list, a pair of ids or a path is not one item, so nothing here reads it as one. */
const ONE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface FavouriteScope {
  projectId: string
  /** The conversation acting. Writes are limited to its own records; a read is never restricted by this. */
  conversationId: string
  writer: string
}

/** What the service can say about a record without deciding anything about it. */
export interface FavouriteCandidate {
  observationId: string
  conversationId?: string
  failed: boolean
  executed: boolean
}

export interface FavouriteOptions {
  /** The host's authorization for a record another conversation in this project made. Without it, writes stay with the acting conversation. */
  authorize?: (candidate: FavouriteCandidate) => boolean
}

interface RequestRow {
  observation_id: string
  operation: string
  result: string
}

interface ObservationRow {
  id: string
  project_id: string
  list_id: string | null
  failed: number
  executed: number
}

const nowIso = (): string => new Date().toISOString()

/** Only an outcome that names a record the call may speak of reports the id; a refusal reports the state alone. */
const outcomeOf = (state: FavouriteState, observationId?: string, reason?: string, replay = false): FavouriteOutcome => ({
  ...(observationId === undefined ? {} : { observationId }),
  state,
  ...(reason === undefined ? {} : { reason }),
  ...(replay ? { replay: true } : {})
})

export class FavouriteService 
{
  private readonly sqlite: SqliteFile
  private readonly scope: FavouriteScope
  private readonly options: FavouriteOptions

  constructor(sqlite: SqliteFile, scope: FavouriteScope, options: FavouriteOptions = {}) 
{
    this.sqlite = sqlite
    this.scope = { projectId: scope.projectId, conversationId: scope.conversationId, writer: scope.writer }
    this.options = options
  }

  /** Applies one operation to one record. It writes the membership table and its own request row, and nothing else. */
  async apply(operation: FavouriteOperation): Promise<FavouriteOutcome> 
{
    const id = operation.observationId.trim()
    const requestId = operation.requestId.trim()
    if (!ONE_UUID.test(id)) return outcomeOf("denied", undefined, "this contract takes exactly one observation UUID; nothing was written")
    if (requestId === "" || requestId.length > MAX_REQUEST_ID_CHARS) return outcomeOf("denied", undefined, `a request id between 1 and ${MAX_REQUEST_ID_CHARS} characters is required, so a retry can be recognised as the same request`)
    if (this.scope.writer !== this.scope.conversationId) return outcomeOf("denied", undefined, "the writer is not the conversation making this change")
    const wanted = operation.favourite
    const askedFor = wanted ? "mark" : "unmark"
    return this.sqlite.write((database) => 
{
      const prior = read<RequestRow>(database, "SELECT observation_id, operation, result FROM evidence_favourite_requests WHERE project_id = ? AND request_id = ?", [this.scope.projectId, requestId])
      if (prior !== undefined) 
{
        // A replay answers with what was recorded for it. The membership may have moved since; that does not change the answer.
        if (prior.observation_id === id && prior.operation === askedFor) 
{
          const state = prior.result as FavouriteState
          return outcomeOf(state, state === "changed" || state === "already" ? id : undefined, "answered from the request already recorded for this id; nothing was written again", true)
        }
        return outcomeOf("denied", undefined, `this request id already answered a ${prior.operation} for another record, so it cannot answer a different one`)
      }
      const record = read<ObservationRow>(database, "SELECT id, project_id, list_id, failed, executed FROM todo_tool_observations WHERE id = ?", [id])
      if (record === undefined) return this.answer(database, requestId, id, askedFor, "unknown", "no recorded observation answers this id")
      if (record.project_id !== this.scope.projectId) return this.answer(database, requestId, id, askedFor, "denied", "this record belongs to a project this call was not given, so nothing about it is reported")
      const holder = record.list_id === null ? undefined : read<{ conversation_id: string }>(database, "SELECT conversation_id FROM todo_lists WHERE id = ?", [record.list_id])
      if (holder !== undefined && holder.conversation_id !== this.scope.conversationId) 
{
        if (!this.authorizes(record, holder.conversation_id)) return this.answer(database, requestId, id, askedFor, "denied", "this record belongs to another conversation in this project, which this call cannot change")
      }
      const member = (read<{ n: number }>(database, "SELECT COUNT(*) AS n FROM evidence_favourites WHERE project_id = ? AND observation_id = ?", [this.scope.projectId, id])?.n ?? 0) === 1
      const state: FavouriteState = member === wanted ? "already" : "changed"
      if (state === "changed") 
{
        if (wanted) execute(database, "INSERT INTO evidence_favourites(observation_id, project_id, marked_at) VALUES (?, ?, ?)", [id, this.scope.projectId, nowIso()])
        else execute(database, "DELETE FROM evidence_favourites WHERE project_id = ? AND observation_id = ?", [this.scope.projectId, id])
      }
      return this.answer(database, requestId, id, askedFor, state)
    })
  }

  /** Membership as stored. Absence is the default, so a read that finds no row says nothing rather than `false`. */
  async membership(observationId: string): Promise<boolean> 
{
    const id = observationId.trim()
    if (!ONE_UUID.test(id)) return false
    return this.sqlite.read((database) => (read<{ n: number }>(database, "SELECT COUNT(*) AS n FROM evidence_favourites WHERE project_id = ? AND observation_id = ?", [this.scope.projectId, id])?.n ?? 0) === 1)
  }

  /** The request row this call wrote, as it is stored. */
  async recordedRequest(requestId: string): Promise<FavouriteOutcome | undefined> 
{
    return this.sqlite.read((database) => 
{
      const stored = read<RequestRow>(database, "SELECT observation_id, operation, result FROM evidence_favourite_requests WHERE project_id = ? AND request_id = ?", [this.scope.projectId, requestId.trim()])
      if (stored === undefined) return undefined
      const state = stored.result as FavouriteState
      return outcomeOf(state, state === "changed" || state === "already" ? stored.observation_id : undefined)
    })
  }

  /** Records the request itself. A refusal is an answer for this request id; membership is untouched by it. */
  private answer(database: Database, requestId: string, observationId: string, operation: string, state: FavouriteState, reason?: string): FavouriteOutcome 
{
    execute(database, "INSERT INTO evidence_favourite_requests(project_id, request_id, observation_id, operation, result, created_at) VALUES (?, ?, ?, ?, ?, ?)", [this.scope.projectId, requestId, observationId, operation, state, nowIso()])
    return outcomeOf(state, state === "changed" || state === "already" ? observationId : undefined, reason)
  }

  private authorizes(record: ObservationRow, conversationId: string): boolean 
{
    if (this.options.authorize === undefined) return false
    return this.options.authorize({
      observationId: record.id,
      conversationId,
      failed: record.failed === 1,
      executed: record.executed === 1
    })
  }
}