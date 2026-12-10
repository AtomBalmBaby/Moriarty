/**
 * Stage 6's protection record for user requests and task intent (design §7, Rule 0).
 *
 * One row per segment of what the model is shown: what the segment is, which conversation and which record
 * it came from, its place in the order, and the protection that follows from what it is. The text stays in
 * the transcript; this row names where it came from rather than holding a copy of the conversation, so the
 * protection record is not the only source for what the user said.
 *
 * Protection is not a flag a caller can set:
 * - `user_instruction` is always protected, and so are system/tool policy and the pending task state, because
 *   those are what the model must keep acting on;
 * - an attempt to record one of them as droppable is refused, and nothing in this service changes a stored
 *   segment's protection, so no model operation and no setting can unset it;
 * - a later user change gets a `supersedes` edge through Stage 4's index. The original request keeps its row,
 *   its protection and its text: supersession is a relationship, not a stale classification (Rule 0).
 *
 * A preference over a segment is still only retention priority (Rule 5). This record decides nothing about
 * validity, permission or the cap; it records what a segment is, so a projector can be held to it.
 */
import { randomUUID } from "node:crypto"

import type { DependencyIndex } from "./dependency-index"
import type { SqliteFile } from "./sqlite"
import type { SegmentKind, SegmentProtection, StoredContextSegment } from "./types"

/** What a segment is protects it, whatever a caller or a setting asks for. */
const PROTECTED_BY_KIND: readonly SegmentKind[] = ["user_instruction", "system_policy", "task_state"]

const KINDS: readonly SegmentKind[] = ["user_instruction", "system_policy", "task_state", "assistant_reply", "evidence_projection"]

export interface ProtectionScope {
  projectId: string
  conversationId: string
  writer: string
}

/** What the host knows about one segment when it records it. No text is carried here. */
export interface ProtectionInput {
  kind: SegmentKind
  executionId?: string
  /** The record this segment came from, when an operation produced one. Never invented for a segment that has none. */
  observationId?: string
  ageOrder: number
  approxTokens: number
  /** What the caller believes about prunability. It is only heard for a kind that is not protected by what it is. */
  requestedProtected?: boolean
}

export type ProtectionOutcome =
  | { state: "recorded"; segment: StoredContextSegment }
  | { state: "refused"; reason: string }

interface SegmentRow {
  id: string
  project_id: string
  conversation_id: string
  execution_id: string | null
  kind: string
  observation_id: string | null
  protected: number
  favourite: number
  age_order: number
  approx_tokens: number
  created_at: string
}

const nowIso = (): string => new Date().toISOString()

const segmentOf = (row: SegmentRow): StoredContextSegment => ({
  id: row.id,
  projectId: row.project_id,
  conversationId: row.conversation_id,
  ...(row.execution_id === null ? {} : { executionId: row.execution_id }),
  ...(row.observation_id === null ? {} : { observationId: row.observation_id }),
  kind: row.kind as SegmentKind,
  protected: row.protected === 1,
  favourite: row.favourite === 1,
  ageOrder: row.age_order,
  approxTokens: row.approx_tokens,
  createdAt: row.created_at
})

/** Whether this segment may be dropped by a retention rule. Protected content is never dropped, only reported. */
export const prunableOf = (kind: SegmentKind): boolean => !PROTECTED_BY_KIND.includes(kind)

export class ProtectedIntent 
{
  private readonly sqlite: SqliteFile
  private readonly scope: ProtectionScope
  private readonly index?: DependencyIndex

  constructor(sqlite: SqliteFile, scope: ProtectionScope, index?: DependencyIndex) 
{
    this.sqlite = sqlite
    this.scope = { projectId: scope.projectId, conversationId: scope.conversationId, writer: scope.writer }
    this.index = index
  }

  /** Records one segment. A kind that is protected by what it is cannot be recorded as droppable. */
  async record(input: ProtectionInput): Promise<ProtectionOutcome> 
{
    const kind = input.kind
    if (!KINDS.includes(kind)) return { state: "refused", reason: `segment kind ${kind} is not one this record knows` }
    if (!Number.isSafeInteger(input.ageOrder) || input.ageOrder < 1) return { state: "refused", reason: "ageOrder must be a whole number from 1, so the order a projector reads is the order it was recorded in" }
    if (!Number.isSafeInteger(input.approxTokens) || input.approxTokens < 0) return { state: "refused", reason: "approxTokens must be a whole number from 0" }
    if (input.requestedProtected === false && PROTECTED_BY_KIND.includes(kind)) 
{
      return { state: "refused", reason: `a ${kind} segment is protected by what it is; this call cannot record it as droppable, and nothing was written` }
    }
    const protectedByKind = PROTECTED_BY_KIND.includes(kind)
    if (input.observationId !== undefined && input.observationId.trim() === "") return { state: "refused", reason: "an empty observation id is not a record this segment came from" }
    return this.sqlite.write((database) => 
{
      const created = database.prepare("SELECT COUNT(*) AS n FROM todo_tool_observations WHERE id = ?").get(input.observationId?.trim() ?? "") as { n: number } | undefined
      if (input.observationId !== undefined && (created?.n ?? 0) === 0) return { state: "refused", reason: `no recorded observation answers ${input.observationId}, so this segment cannot be linked to a record that does not exist` }
      const segment = {
        id: randomUUID(),
        projectId: this.scope.projectId,
        conversationId: this.scope.conversationId,
        ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
        kind,
        ...(input.observationId === undefined ? {} : { observationId: input.observationId.trim() }),
        protected: protectedByKind,
        favourite: false,
        ageOrder: input.ageOrder,
        approxTokens: input.approxTokens,
        createdAt: nowIso()
      }
      database.prepare("INSERT INTO context_segments(id, project_id, conversation_id, execution_id, kind, observation_id, protected, favourite, age_order, approx_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(segment.id, segment.projectId, segment.conversationId, segment.executionId ?? null, segment.kind, segment.observationId ?? null, segment.protected ? 1 : 0, 0, segment.ageOrder, segment.approxTokens, segment.createdAt)
      return { state: "recorded", segment }
    })
  }

  /** The recorded segments for one conversation, in the order they were recorded. A read never restricts them. */
  async segmentsFor(conversationId?: string): Promise<SegmentProtection[]> 
{
    const wanted = conversationId === undefined ? this.scope.conversationId : conversationId.trim()
    return this.sqlite.read((database) => (database.prepare(
      "SELECT id, project_id, conversation_id, execution_id, kind, observation_id, protected, favourite, age_order, approx_tokens, created_at FROM context_segments WHERE project_id = ? AND conversation_id = ? ORDER BY age_order, created_at, id"
    ).all(this.scope.projectId, wanted) as SegmentRow[]).map((row) => ({ segment: segmentOf(row), prunable: prunableOf(row.kind as SegmentKind) })))
  }

  /**
   * Records that a later decision replaced an earlier one for future action. The original keeps its row, its
   * protection and its text: this is the relationship Stage 4's index knows, not a stale classification.
   */
  async supersede(input: { previousObservationId: string; observationId: string }): Promise<{ state: "recorded" | "refused"; reason: string }> 
{
    const previous = input.previousObservationId.trim()
    const current = input.observationId.trim()
    if (previous === "" || current === "" || previous === current) return { state: "refused", reason: "supersession needs two different records" }
    if (this.index === undefined) return { state: "refused", reason: "no dependency index was supplied, so no relationship can be recorded here" }
    const edge = this.index.recordEdge({ derivedObservationId: current, sourceObservationId: previous, kind: "supersedes" }, nowIso())
    if (edge === undefined) return { state: "refused", reason: "neither side is a record this project established, so no supersession was written" }
    return { state: "recorded", reason: `the later decision replaced ${current === previous ? "" : current} for future action; ${previous} stays protected as the original request` }
  }

  /** The protection the record holds for one segment. It reports what is stored; it changes nothing. */
  async protectionOf(segmentId: string): Promise<SegmentProtection | undefined> 
{
    return this.sqlite.read((database) => 
{
      const row = database.prepare("SELECT id, project_id, conversation_id, execution_id, kind, observation_id, protected, favourite, age_order, approx_tokens, created_at FROM context_segments WHERE project_id = ? AND id = ?").get(this.scope.projectId, segmentId.trim()) as SegmentRow | undefined
      if (row === undefined) return undefined
      return { segment: segmentOf(row), prunable: prunableOf(row.kind as SegmentKind) }
    })
  }
}