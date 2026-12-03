import { createHash, randomUUID } from "node:crypto"

import { logger } from "../../common/logger"
import type { ResultGap, ToolResultIntegrity } from "../../common/types"

import { CurrentEvidenceResolver } from "./current-resolution"
import { DependencyIndex } from "./dependency-index"
import {
  displayArguments,
  type EvidenceHit,
  type EvidenceSource,
  MAX_EVIDENCE_TEXT,
  type ObservedSourceReference,
  type ObservedVersion,
  preserveEvidence,
  redactEvidence,
  samePath,
  type SourceRole
} from "./evidence"
import { ProjectEvidenceAccess } from "./evidence-access"
import { createPolicySource, type PolicySource } from "./evidence-config"
import { ProjectEvidenceStore, storedOutcomeForObservation, textCapture } from "./evidence-store"
import { FavouriteOptions, FavouriteScope, FavouriteService } from "./favourites"
import { validateIntentTaskPlan } from "./intent-plan"
import { rootLabelOf } from "./project-home"
import { ProtectedIntent } from "./protected-intent"
import { SourceLocation, SourceRoots, toPosixPath } from "./source-roots"
import { type RecordedSourceReference, type SourceBoundaryOptions, SourceValidityBoundary } from "./source-validity"
import { type Database, SqliteFile, type SqliteLocation } from "./sqlite"
import {
  type AcceptedFact,
  type AcceptedFactUsage,
  type AddTodoEvidenceInput,
  type AnswerRequirement,
  type ChildTodoContext,
  type ChildTodoDecision,
  type ChildTodoDecisionKind,
  type ChildTodoOutcome,
  type ChildTodoProposal,
  type CreateTodoInput,
  type EditOperationInput,
  type EditOperationRecord,
  type EditOperationRecoveryAudit,
  type EditOperationStatus,
  type EvidenceAccess,
  type EvidenceAccessScope,
  type EvidenceUseKind,
  type GitDurableBackend,
  type GitSettlement,
  type GitTaskRestrictions,
  type IntentPlanContext,
  type IntentPlanOutline,
  type IntentPlanOutlineChild,
  type IntentTaskPlan,
  type ProjectEvidenceRequest,
  type RecordedObservation,
  type RelocationCandidate,
  type RelocationSource,
  type RequirementActivation,
  type RetainedObservationEvidence,
  type StoredGitOperation,
  type StoredGitOwnership,
  type StoredGitSession,
  type SymbolAlias,
  type TodoAssessmentReaction,
  type TodoAssessmentScoreValue,
  type TodoAssessmentView,
  type TodoCompletionClaim,
  TodoConflictError,
  type TodoCreateOutcome,
  type TodoEvaluation,
  type TodoEvaluationDecision,
  type TodoEvidence,
  type TodoItem,
  type TodoListRequest,
  type TodoListSnapshot,
  type TodoObservation,
  type TodoObservationStatus,
  type TodoPriority,
  type TodoReviewPackage,
  type TodoSource,
  type TodoStatus,
  type TodoToolEvidenceStatus,
  type TodoToolObservation,
  type TodoToolObservationInput,
  type TodoVerification,
  type TodoWriteRequest,
  type TypedCriterion,
  type UnresolvedEditOperation,
  type UpdateTodoInput} from "./types"

interface ProjectRow {
  id: string
  fingerprint: string
}

interface ListRow {
  id: string
  project_id: string
  conversation_id: string
  revision: number
}

interface ItemRow {
  id: string
  list_id: string
  parent_id: string | null
  title: string
  details: string | null
  status: TodoStatus
  verification: TodoVerification
  priority: TodoPriority
  created_by: "user" | "model"
  source: TodoSource
  criteria_json?: string | null
  sort_order: number
  blocked_reason: string | null
  version: number
  created_at: string
  updated_at: string
}

const now = () => new Date().toISOString()

/** Content digest for an edit's precondition or postcondition. Only digests are persisted, never file text. */
export const editDigest = (text: string): string => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex")
/** Canonical JSON of a task's typed criteria, the only stored acceptance representation. */
const criteriaJson = (criteria: TypedCriterion[]): string => JSON.stringify(criteria)
const storedCriteria = (json: string | null | undefined): TypedCriterion[] | undefined => json ? JSON.parse(json) as TypedCriterion[] : undefined
/** Typed criteria of an active plan task. Active tasks always carry them, so a missing value is corrupt storage. */
const requiredCriteria = (json: string | null | undefined): TypedCriterion[] => {
  const criteria = storedCriteria(json)
  if (!criteria) throw new Error("Active TODO plan task has no typed criteria")
  return criteria
}
/** Display text of typed criteria, derived for projections that need strings. */
const displayOf = (criteria: TypedCriterion[]): string[] => criteria.map((criterion) => criterion.description)
type TodoLogField = string | number | boolean | null
const logTodoEvent = (event: string, fields: Record<string, TodoLogField>, level: "info" | "debug" = "info") => {
  const line = "[Todo] " + event + " " + JSON.stringify(fields)
  if (level === "debug") logger.debug(line)
  else logger.info(line)
}
const validStatuses = new Set<TodoStatus>(["pending", "in_progress", "in_review", "blocked", "completed", "cancelled"])
const validPriorities = new Set<TodoPriority>(["low", "normal", "high", "urgent"])
const statusTransitions: Record<TodoStatus, Set<TodoStatus>> = {
  pending: new Set(["in_progress", "in_review", "blocked", "cancelled"]),
  in_progress: new Set(["pending", "in_review", "blocked", "cancelled"]),
  in_review: new Set(["in_progress", "blocked", "cancelled"]),
  blocked: new Set(["pending", "in_progress", "in_review", "cancelled"]),
  completed: new Set(["pending", "in_progress"]),
  cancelled: new Set(["pending", "in_progress"])
}

type SqlValue = string | number | bigint | Buffer | null

const rows = <T>(database: Database, sql: string, values: SqlValue[] = []): T[] => database.prepare(sql).all(...values) as T[]

const execute = (database: Database, sql: string, values: SqlValue[] = []) => database.prepare(sql).run(...values)

const itemOf = (row: ItemRow): TodoItem => ({
  id: row.id,
  listId: row.list_id,
  parentId: row.parent_id ?? undefined,
  title: row.title,
  details: row.details ?? undefined,
  status: row.status,
  verification: row.verification,
  priority: row.priority,
  createdBy: row.created_by,
  source: row.source,
  criteria: storedCriteria(row.criteria_json),
  sortOrder: row.sort_order,
  blockedReason: row.blocked_reason ?? undefined,
  version: row.version,
  createdAt: row.created_at,
  updatedAt: row.updated_at
})

const parseRequest = <T>(database: Database, listId: string, requestId: string, operation: string): T | undefined => {
  const [stored] = rows<{ operation: string; result_json: string }>(
    database,
    "SELECT operation, result_json FROM todo_requests WHERE list_id = ? AND request_id = ?",
    [listId, requestId]
  )
  if (!stored) return undefined
  if (stored.operation !== operation) throw new TodoConflictError("This request ID was already used for a different TODO operation")
  return JSON.parse(stored.result_json) as T
}

const recordRequest = (database: Database, listId: string, requestId: string, operation: string, result: unknown) => {
  execute(database,
    "INSERT INTO todo_requests(list_id, request_id, operation, result_json, created_at) VALUES (?, ?, ?, ?, ?)",
    [listId, requestId, operation, JSON.stringify(result), now()]
  )
}

/** Raised when a conversation other than the list's own tries to change that list. Reads are never restricted. */
export class TodoWriteDeniedError extends Error {
  constructor(conversationId: string) {
    super(`Conversation ${conversationId.trim()} cannot change another conversation's TODO list`)
    this.name = "TodoWriteDeniedError"
  }
}

const assertWriter = (request: TodoWriteRequest): void => {
  if (request.writer.trim() !== request.conversationId.trim()) throw new TodoWriteDeniedError(request.conversationId)
}

const findList = (database: Database, request: TodoListRequest): ListRow | undefined => {
  const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
  if (!project) return undefined
  return rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
}

interface PlanTaskLink {
  taskId: string
  criteria: TypedCriterion[]
  dependencies: string[]
}

interface PlanMembership {
  /** Active, non-cancelled TODO items in the list. */
  items: Map<string, ItemRow>
  /** Each plan member mapped to the plan task at or above it. Walks are cycle-guarded. */
  planTaskOf: Map<string, string>
  /** Plan task links keyed by TODO item ID. */
  tasks: Map<string, PlanTaskLink>
}

/**
 * Names an item that this list's plan superseded, for a lookup that only accepts active tasks. Returns undefined for
 * any other item, so other conversations' items and unknown IDs keep the caller's generic message.
 */
const supersededItemMessage = (database: Database, listId: string, itemId: string): string | undefined =>
  rows<{ item_id: string }>(database, "SELECT item_id FROM todo_intent_tasks WHERE list_id = ? AND item_id = ? AND active = 0", [listId, itemId])[0]
    ? "TODO item belongs to a superseded plan revision and is no longer part of the active plan"
    : undefined

const planMembership = (database: Database, listId: string): PlanMembership => {
  const items = new Map<string, ItemRow>(
    rows<ItemRow>(database, "SELECT * FROM todo_items WHERE list_id = ? AND status != 'cancelled' ORDER BY sort_order, created_at", [listId])
      .map((row): [string, ItemRow] => [row.id, row])
  )
  const tasks = new Map<string, PlanTaskLink>(
    rows<{ item_id: string; task_id: string; criteria_json: string | null; dependencies_json: string }>(
      database,
      "SELECT item_id, task_id, criteria_json, dependencies_json FROM todo_intent_tasks WHERE list_id = ? AND active = 1",
      [listId]
    )
      .filter((task) => items.has(task.item_id))
      .map((task): [string, PlanTaskLink] => [task.item_id, {
        taskId: task.task_id,
        criteria: requiredCriteria(task.criteria_json),
        dependencies: JSON.parse(task.dependencies_json) as string[]
      }])
  )
  const planTaskOf = new Map<string, string>()
  for (const id of items.keys()) {
    const seen = new Set<string>()
    let current: string | null = id
    while (current && items.has(current) && !seen.has(current)) {
      if (tasks.has(current)) {
        planTaskOf.set(id, current)
        break
      }
      seen.add(current)
      current = items.get(current)!.parent_id
    }
  }
  return { items, planTaskOf, tasks }
}

/** Returns the plan task that anchors the parent, or throws when the parent cannot take a child. */
const anchorForParent = (membership: PlanMembership, parentId: string): string => {
  if (!membership.items.has(parentId)) throw new Error("todo_parent_id must name an active TODO in this conversation's plan")
  const anchor = membership.planTaskOf.get(parentId)
  if (!anchor) throw new Error("The parent TODO is not part of the authoritative plan")
  return anchor
}

const childFingerprint = (proposal: Pick<ChildTodoProposal, "parentId" | "title" | "details">): string =>
  createHash("sha256")
    .update(JSON.stringify([proposal.parentId, normalizeTodoTitle(proposal.title), (proposal.details ?? "").replace(/\s+/g, " ").trim().toLowerCase()]))
    .digest("hex")

const insertItem = (
  database: Database,
  listId: string,
  input: { parentId?: string; title: string; details?: string; priority: TodoPriority; actor: "user" | "model"; requestId: string }
): string => {
  const createdAt = now()
  const id = randomUUID()
  execute(database,
    `INSERT INTO todo_items(id, list_id, parent_id, title, details, status, verification, priority, created_by, source, sort_order, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 'not_checked', ?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM todo_items WHERE list_id = ?), 1, ?, ?)`,
    [id, listId, input.parentId ?? null, input.title, input.details ?? null, input.priority, input.actor, input.actor, listId, createdAt, createdAt]
  )
  bumpList(database, listId, id, "item_created", input.actor, input.requestId, { title: input.title, parentId: input.parentId, priority: input.priority })
  return id
}

const liveChildOutcome = (database: Database, listId: string, outcome: ChildTodoOutcome): ChildTodoOutcome | undefined => {
  if (!outcome.itemId) return outcome
  const [item] = rows<{ status: TodoStatus }>(database, "SELECT status FROM todo_items WHERE id = ? AND list_id = ?", [outcome.itemId, listId])
  return item && item.status !== "cancelled" ? outcome : undefined
}

const recordedChildOutcome = (database: Database, listId: string, proposal: ChildTodoProposal): ChildTodoOutcome | undefined => {
  const [prior] = rows<{ fingerprint: string; result_json: string }>(
    database,
    "SELECT fingerprint, result_json FROM todo_child_proposals WHERE list_id = ? AND request_id = ?",
    [listId, proposal.requestId]
  )
  if (!prior) return undefined
  if (prior.fingerprint !== childFingerprint(proposal)) throw new TodoConflictError("This request ID was already used for a different child TODO proposal")
  return JSON.parse(prior.result_json) as ChildTodoOutcome
}

const childContext = (membership: PlanMembership, plan: { plan_id: string; revision: number; goal: string }, parentId: string): ChildTodoContext => {
  const parent = membership.items.get(parentId)!
  const ownLink = membership.tasks.get(parentId)
  const titleByTaskId = new Map([...membership.tasks].map(([itemId, link]) => [link.taskId, membership.items.get(itemId)!.title]))
  return {
    planId: plan.plan_id,
    revision: plan.revision,
    goal: plan.goal,
    parent: {
      id: parent.id,
      title: parent.title,
      details: parent.details ?? undefined,
      status: parent.status,
      acceptance: displayOf(ownLink?.criteria ?? []),
      dependsOn: (ownLink?.dependencies ?? []).flatMap((taskId) => titleByTaskId.get(taskId) ?? [])
    },
    children: [...membership.items.values()]
      .filter((item) => item.parent_id === parentId && membership.planTaskOf.has(item.id))
      .map((item) => ({ itemId: item.id, parentItemId: parentId, title: item.title, status: item.status })),
    planItems: [...membership.tasks.keys()].map((itemId) => {
      const item = membership.items.get(itemId)!
      return { id: item.id, title: item.title, status: item.status }
    })
  }
}

const unresolvedEditTarget = (database: Database, projectId: string, target: string): { id: string; conversationId: string | null } | undefined =>
  rows<{ id: string; conversationId: string | null }>(database,
    "SELECT e.id AS id, l.conversation_id AS conversationId FROM todo_edit_operations e JOIN todo_lists l ON l.id = e.list_id WHERE l.project_id = ? AND e.target = ? AND e.status IN ('dispatched','diverged') LIMIT 1", [projectId, target])[0]

type EditOperationRow = { id: string; itemId: string | null; ownerId: string | null; target: string; mode: "apply" | "review"; preDigest: string; postDigest: string; status: EditOperationStatus; detail: string; createdAt: number; updatedAt: number }

const toEditOperationRecord = (row: EditOperationRow): EditOperationRecord => ({
  id: row.id,
  itemId: row.itemId ?? undefined,
  ownerId: row.ownerId ?? undefined,
  target: row.target,
  mode: row.mode,
  preDigest: row.preDigest,
  postDigest: row.postDigest,
  status: row.status,
  detail: row.detail,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
})

const EDIT_OWNER_HEARTBEAT_MS = 2 * 60 * 1000

type EditOwnerEventRow = {
  eventType: string
  payloadJson: string
  createdAt: string
}

const editOwnerEvents = (database: Database, listId: string, ownerId: string): Array<{ event: "heartbeat" | "terminated"; sessionId?: string; at: number }> =>
  rows<EditOwnerEventRow>(database,
    "SELECT event_type AS eventType, payload_json AS payloadJson, created_at AS createdAt FROM todo_events WHERE list_id = ? AND event_type IN ('edit_owner_heartbeat','edit_owner_terminated') ORDER BY created_at DESC",
    [listId])
    .flatMap((row) => {
      try {
        const payload = JSON.parse(row.payloadJson) as { ownerId?: unknown; sessionId?: unknown }
        if (payload.ownerId !== ownerId) return []
        const at = Date.parse(row.createdAt)
        if (!Number.isFinite(at)) return []
        return [{
          event: row.eventType === "edit_owner_terminated" ? "terminated" as const : "heartbeat" as const,
          sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
          at
        }]
      } catch {
        return []
      }
    })

const editOwnerLiveness = (database: Database, listId: string, ownerId: string | undefined): {
  ownerLiveness: "live" | "abandoned" | "uncertain"
  ownerHeartbeatAt?: string
  ownerSessionId?: string
} => {
  if (!ownerId) return { ownerLiveness: "uncertain" }
  const events = editOwnerEvents(database, listId, ownerId)
  const terminated = events.find((event) => event.event === "terminated")
  const heartbeat = events.find((event) => event.event === "heartbeat")
  if (terminated && (!heartbeat || terminated.at >= heartbeat.at)) {
    return { ownerLiveness: "abandoned", ownerHeartbeatAt: new Date(terminated.at).toISOString(), ownerSessionId: terminated.sessionId }
  }
  if (!heartbeat) return { ownerLiveness: "uncertain" }
  if (Date.now() - heartbeat.at <= EDIT_OWNER_HEARTBEAT_MS) {
    return { ownerLiveness: "live", ownerHeartbeatAt: new Date(heartbeat.at).toISOString(), ownerSessionId: heartbeat.sessionId }
  }
  return { ownerLiveness: "uncertain", ownerHeartbeatAt: new Date(heartbeat.at).toISOString(), ownerSessionId: heartbeat.sessionId }
}

const ensureList = (database: Database, request: TodoListRequest): ListRow => {
  const fingerprint = request.projectFingerprint.trim()
  const conversationId = request.conversationId.trim()
  if (!fingerprint || fingerprint.length > 256) throw new Error("Invalid project identity")
  if (!conversationId || conversationId.length > 256) throw new Error("Invalid conversation identity")

  const existingProject = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [fingerprint])[0]
  const projectId = existingProject?.id ?? randomUUID()
  if (!existingProject) execute(database, "INSERT INTO todo_projects(id, fingerprint, created_at) VALUES (?, ?, ?)", [projectId, fingerprint, now()])

  let list = rows<ListRow>(
    database,
    "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?",
    [projectId, conversationId]
  )[0]
  if (!list) {
    const listId = randomUUID()
    execute(database,
      "INSERT INTO todo_lists(id, project_id, conversation_id, revision, created_at) VALUES (?, ?, ?, 0, ?)",
      [listId, projectId, conversationId, now()]
    )
    list = { id: listId, project_id: projectId, conversation_id: conversationId, revision: 0 }
  }
  return list
}

interface AssessmentRow {
  id: string
  item_id: string
  item_version: number
  status: TodoObservationStatus
  task_version: number
  result_version: number
  created_at: string
  progress_score: number | null
  progress_explanation: string | null
  verification_score: number | null
  verification_explanation: string | null
  reason: string | null
  reaction: TodoAssessmentReaction | null
}

const assessmentSelect = `SELECT assessments.id, assessments.item_id, items.version AS item_version, assessments.status, assessments.task_version,
  assessments.result_version, assessments.created_at, assessments.progress_score, assessments.progress_explanation,
  assessments.verification_score, assessments.verification_explanation, assessments.reason,
  (SELECT reactions.reaction FROM todo_assessment_reactions AS reactions WHERE reactions.assessment_id = assessments.id ORDER BY reactions.seq DESC LIMIT 1) AS reaction
  FROM todo_assessments AS assessments JOIN todo_items AS items ON items.id = assessments.item_id`

/** An assessment is stale once its TODO has changed after the evaluation write that produced it. */
const assessmentViewOf = (row: AssessmentRow): TodoAssessmentView => {
  const view: TodoAssessmentView = {
    id: row.id,
    status: row.status,
    taskVersion: row.task_version,
    stale: row.result_version !== row.item_version,
    createdAt: row.created_at
  }
  if (row.status === "assessed") {
    view.progress = { score: row.progress_score as TodoAssessmentScoreValue, explanation: row.progress_explanation ?? "" }
    view.verification = { score: row.verification_score as TodoAssessmentScoreValue, explanation: row.verification_explanation ?? "" }
  } else {
    view.reason = row.reason ?? "unavailable"
  }
  if (row.reaction) view.reaction = row.reaction
  return view
}

const snapshotFor = (database: Database, list: ListRow, includeCompleted = true, pending: ReadonlyMap<string, ReadonlySet<string>> = new Map()): TodoListSnapshot => {
  const itemRows = rows<ItemRow>(
    database,
    `SELECT items.id, items.list_id, items.parent_id, items.title, items.details, items.status, items.verification, items.priority,
            items.created_by, items.source, tasks.criteria_json, items.sort_order, items.blocked_reason,
            items.version, items.created_at, items.updated_at
     FROM todo_items AS items LEFT JOIN todo_intent_tasks AS tasks ON tasks.item_id = items.id
     WHERE items.list_id = ? ${includeCompleted ? "" : "AND items.status NOT IN ('completed','cancelled')"}
     ORDER BY items.sort_order, items.created_at`,
    [list.id]
  )
  const assessments = new Map(rows<AssessmentRow>(database, `${assessmentSelect} JOIN todo_assessment_current AS current ON current.assessment_id = assessments.id WHERE current.list_id = ?`, [list.id])
    .map((row) => [row.item_id, row]))
  return {
    id: list.id,
    projectId: list.project_id,
    conversationId: list.conversation_id,
    revision: list.revision,
    items: itemRows.map((row) => {
      const item = itemOf(row)
      const assessment = assessments.get(row.id)
      const projected = assessment ? { ...item, assessment: assessmentViewOf(assessment) } : item
      return (pending.get(row.id)?.size ?? 0) > 0 ? { ...projected, assessmentPending: true } : projected
    })
  }
}

const bumpList = (database: Database, listId: string, itemId: string | undefined, eventType: string, actor: string, requestId: string, payload: unknown) => {
  execute(database, "UPDATE todo_lists SET revision = revision + 1 WHERE id = ?", [listId])
  const [revision] = rows<{ revision: number }>(database, "SELECT revision FROM todo_lists WHERE id = ?", [listId])
  execute(database,
    `INSERT INTO todo_events(id, list_id, item_id, list_revision, event_type, actor, request_id, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [randomUUID(), listId, itemId ?? null, revision.revision, eventType, actor, requestId, JSON.stringify(payload), now()]
  )
  return revision.revision
}

const assessmentReactions = new Set<string>(["agree", "disagree", "facepalm"])

/**
 * Keeps an evaluator's observation only when it matches this write's identity and has in-range scores.
 * A mismatch is stored as an unavailable assessment with its reason, so the review result is never discarded.
 */
const storableObservation = (observation: TodoObservation, itemId: string, taskVersion: number, planRevision: number): TodoObservation => {
  const problem = observation.schemaVersion !== 1 ? "assessment schema version is unsupported"
    : observation.taskId !== itemId ? "assessment belongs to a different TODO"
    : observation.taskVersion !== taskVersion ? "assessment was made for a different TODO version"
    : observation.planRevision !== planRevision ? "assessment was made for a different plan revision"
    : observation.status === "assessed" && [observation.progress, observation.verification].some((score) =>
      !Number.isInteger(score.score) || score.score < 1 || score.score > 5 || !score.explanation.trim()) ? "assessment scores are out of range"
    : undefined
  if (!problem) return observation
  return {
    schemaVersion: 1,
    id: observation.id,
    taskId: observation.taskId,
    taskVersion: observation.taskVersion,
    planRevision: observation.planRevision,
    runId: observation.runId,
    evaluator: observation.evaluator,
    createdAt: observation.createdAt,
    status: "unavailable",
    reason: problem
  }
}

/** Immutable assessment row plus the current projection for its TODO. Superseded rows remain as history. */
const recordAssessment = (database: Database, listId: string, itemId: string, evaluationId: string, requestId: string, observation: TodoObservation, resultVersion: number, moveCurrent = true): void => {
  const assessed = observation.status === "assessed" ? observation : undefined
  execute(database,
    `INSERT INTO todo_assessments(id, list_id, item_id, evaluation_id, evaluation_request_id, task_version, result_version, plan_revision, status,
       progress_score, progress_explanation, verification_score, verification_explanation, evidence_refs_json, reason, evaluator_provider, evaluator_model, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [observation.id, listId, itemId, evaluationId, requestId, observation.taskVersion, resultVersion, observation.planRevision, observation.status,
      assessed?.progress.score ?? null, assessed?.progress.explanation ?? null, assessed?.verification.score ?? null, assessed?.verification.explanation ?? null,
      JSON.stringify(assessed?.evidenceRefs ?? []), observation.status === "unavailable" ? observation.reason : null,
      observation.evaluator.provider, observation.evaluator.model, observation.createdAt])
  if (!moveCurrent) return
  execute(database,
    `INSERT INTO todo_assessment_current(item_id, list_id, assessment_id) VALUES (?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET list_id = excluded.list_id, assessment_id = excluded.assessment_id`,
    [itemId, listId, observation.id])
}

/**
 * Proof that a completion came from an explicit user action in the TODO panel.
 * Only the webview bridge may create one; model tools never receive it, so a
 * model-supplied `actor` or `verification` argument cannot grant approval.
 */
export interface TrustedUserApproval {
  readonly source: "todo-panel"
}

export const trustedTodoPanelApproval: TrustedUserApproval = Object.freeze({ source: "todo-panel" })

const normalizeTodoTitle = (title: string) => title.toLowerCase().replace(/\s+/g, " ").replace(/[\s.!:;]+$/, "").trim()
const normalizeTodoIdentity = (title: string) => normalizeTodoTitle(title)
  .split(" ")
  .filter((word) => word && word !== "the" && word !== "a" && word !== "an")
  .join(" ")

const OVERLAP_STOP_WORDS = new Set(["a", "an", "and", "for", "from", "in", "of", "on", "the", "to", "with"])
const titleTokens = (title: string) => new Set(normalizeTodoTitle(title).split(/[^a-z0-9]+/).filter((token) => token && !OVERLAP_STOP_WORDS.has(token)))

/**
 * Matches a model-proposed title to a single authoritative plan task when at
 * least three meaningful words are shared and cover most of the smaller title.
 * Ties and weak overlaps return undefined so distinct work is never merged.
 */
const planOverlapMatch = (candidates: ItemRow[], title: string): ItemRow | undefined => {
  const wanted = titleTokens(title)
  if (wanted.size < 3) return undefined
  const scored = candidates.map((row) => {
    const tokens = titleTokens(row.title)
    const shared = [...wanted].filter((token) => tokens.has(token)).length
    return { row, shared, ratio: shared / Math.min(wanted.size, tokens.size) }
  }).filter((entry) => entry.shared >= 3 && entry.ratio >= 0.75)
    .sort((left, right) => right.shared - left.shared || right.ratio - left.ratio)
  if (!scored.length) return undefined
  const [best, next] = scored
  if (next && next.shared === best.shared && next.ratio === best.ratio) return undefined
  return best.row
}

/**
 * Matches a broad umbrella title that restates several plan tasks at once:
 * most of its meaningful words must appear across at least two distinct plan
 * tasks. The best-matching plan task is returned as the existing record.
 */
const planUmbrellaMatch = (candidates: ItemRow[], title: string): ItemRow | undefined => {
  const wanted = titleTokens(title)
  if (wanted.size < 3) return undefined
  const scored = candidates.map((row) => {
    const tokens = titleTokens(row.title)
    const shared = [...wanted].filter((token) => tokens.has(token)).length
    return { row, shared }
  }).filter((entry) => entry.shared >= 1)
  if (scored.length < 2) return undefined
  const covered = new Set<string>()
  for (const { row } of scored) for (const token of titleTokens(row.title)) if (wanted.has(token)) covered.add(token)
  if (covered.size / wanted.size < 0.75) return undefined
  return scored.sort((left, right) => right.shared - left.shared)[0].row
}

const latestItemEvent = (database: Database, listId: string, itemId: string, eventType: string) =>
  rows<{ list_revision: number; payload_json: string }>(database,
    "SELECT list_revision, payload_json FROM todo_events WHERE list_id = ? AND item_id = ? AND event_type = ? ORDER BY list_revision DESC LIMIT 1",
    [listId, itemId, eventType])[0]

const reviewPathFor = (database: Database, listId: string, itemId: string): TodoCompletionClaim["review"] =>
  rows<{ task_id: string }>(database, "SELECT task_id FROM todo_intent_tasks WHERE item_id = ? AND list_id = ? AND active = 1", [itemId, listId])[0]
    ? "feedback_turn_end"
    : "user_approval"

const PLACEHOLDER_BLOCK_REASONS = new Set(["no reason", "none", "n/a", "na", "tbd", "todo", "unknown", "blocked", "-"])
const isPlaceholderBlockReason = (reason: string) => {
  const normalized = normalizeTodoTitle(reason).replace(/[.!?]+$/, "")
  return normalized.length < 8 || PLACEHOLDER_BLOCK_REASONS.has(normalized)
}

const validateRequestId = (requestId: string) => {
  if (!requestId.trim() || requestId.length > 200) throw new Error("A request ID between 1 and 200 characters is required")
}

/** Per-list storage for retained tool output; beyond the limit the oldest retained output is evicted. */
export interface EvidenceStorageLimits {
  listChars: number
}

export const DEFAULT_EVIDENCE_STORAGE_LIMITS: EvidenceStorageLimits = { listChars: 2_000_000 }

/**
 * Retained observations for a review. With `sharedListId`, observations from
 * every active plan task in that list are included, so one retained read can
 * support several related criteria. Each keeps its own item provenance.
 */
interface AcceptedFactRow {
  id: string
  conversation_id: string | null
  item_id: string | null
  criterion_index: number
  criterion: string
  observation_id: string
  tool_name: string
  symbol: string
  path: string
  start_line: number
  end_line: number
  source_hash: string
  superseded_by: string | null
  plan_id: string
  plan_revision: number
  registered_tool: string | null
  created_at: string
}

const ACCEPTED_FACT_COLUMNS = "evidence.id, lists.conversation_id, evidence.item_id, evidence.criterion_index, evidence.criterion, evidence.observation_id, evidence.tool_name, evidence.symbol, evidence.path, evidence.start_line, evidence.end_line, evidence.source_hash, evidence.superseded_by, evidence.plan_id, evidence.plan_revision, evidence.registered_tool, evidence.created_at"

/**
 * Accepted facts for a project, across all its conversations. "Current" is decided per
 * symbol and path on read: the newest current fact wins, and older ones report it as
 * `supersededBy`. Rows are never rewritten here, so another conversation's record stays intact.
 */
/**
 * Project facts, newest first. Supersession is decided over the whole project before any
 * symbol or path filter, so a filtered query never revives a fact that a newer one replaced.
 * A symbol matches the fact's own symbol or its verified implementation name.
 */
const acceptedFactsFor = (database: Database, projectId: string, options: { symbol?: string; path?: string; includeSuperseded?: boolean } = {}): AcceptedFact[] => {
  const facts = rows<AcceptedFactRow>(database,
    `SELECT ${ACCEPTED_FACT_COLUMNS} FROM todo_accepted_evidence AS evidence LEFT JOIN todo_lists AS lists ON lists.id = evidence.list_id ` +
    "WHERE evidence.project_id = ? ORDER BY evidence.created_at DESC, evidence.id",
    [projectId]
  ).map((row) => ({
    id: row.id,
    conversationId: row.conversation_id ?? undefined,
    itemId: row.item_id ?? undefined,
    criterionIndex: row.criterion_index,
    criterion: row.criterion,
    toolName: row.tool_name,
    planId: row.plan_id,
    planRevision: row.plan_revision,
    symbol: row.symbol,
    registeredTool: row.registered_tool ?? undefined,
    path: row.path,
    startLine: row.start_line,
    endLine: row.end_line,
    observationId: row.observation_id,
    sourceHash: row.source_hash,
    supersededBy: row.superseded_by ?? undefined,
    acceptedAt: row.created_at
  }))
  const newest = new Map<string, string>()
  for (const fact of facts) {
    const key = JSON.stringify([fact.symbol, fact.path])
    if (fact.supersededBy) continue
    const current = newest.get(key)
    if (current) fact.supersededBy = current
    else newest.set(key, fact.id)
  }
  const matches = facts.filter((fact) =>
    (options.symbol === undefined || fact.symbol === options.symbol || fact.registeredTool === options.symbol)
    && (options.path === undefined || fact.path === options.path))
  return options.includeSuperseded ? matches : matches.filter((fact) => !fact.supersededBy)
}

/**
 * Tool-name to implementation links verified from source, across all conversations of a project.
 * Each link is an accepted evidence row that names a registered tool, so it shares that row's provenance and fingerprint.
 */
const symbolAliasesFor = (database: Database, projectId: string): SymbolAlias[] =>
  rows<{ id: string; conversation_id: string; tool_name: string; implementation: string; path: string; start_line: number; end_line: number; observation_id: string; source_hash: string; created_at: string }>(database,
    "SELECT evidence.id, lists.conversation_id, evidence.registered_tool AS tool_name, evidence.symbol AS implementation, evidence.path, evidence.start_line, evidence.end_line, evidence.observation_id, evidence.source_hash, evidence.created_at " +
    "FROM todo_accepted_evidence AS evidence LEFT JOIN todo_lists AS lists ON lists.id = evidence.list_id " +
    "WHERE evidence.project_id = ? AND evidence.registered_tool IS NOT NULL ORDER BY evidence.created_at DESC, evidence.id",
    [projectId]
  ).map((row) => ({
    id: row.id,
    conversationId: row.conversation_id ?? undefined,
    toolName: row.tool_name,
    implementation: row.implementation,
    path: row.path,
    startLine: row.start_line,
    endLine: row.end_line,
    observationId: row.observation_id,
    sourceHash: row.source_hash,
    createdAt: row.created_at
  }))

/**
 * Whether one read_file observation showed every line from startLine through endLine of the path. Coverage comes from the
 * line range the tool reported in its own output header, not from the requested arguments: a read cut short or a request
 * whose end_line the tool did not honor shows only what the header names.
 */
const observationShows = (
  observation: { tool_name: string; evidence_metadata: string | null },
  path: string,
  startLine: number,
  endLine: number
): boolean => {
  if (observation.tool_name !== "read_file" || !observation.evidence_metadata) return false
  const metadata = JSON.parse(observation.evidence_metadata) as { sources?: EvidenceSource[] }
  return (metadata.sources ?? []).some((source) =>
    samePath(source.path, path) &&
    source.startLine !== undefined && source.endLine !== undefined &&
    source.startLine <= startLine && source.endLine >= endLine)
}

/**
 * Stores host-verified source facts from an accepted evaluation, in the reviewed conversation's list only.
 * A new fact supersedes earlier facts for the same symbol and path in that list. Project-wide currency is resolved on read.
 */
const recordAcceptedFacts = (
    database: Database,
    listId: string,
    projectId: string,
    plan: { plan_id: string; revision: number },
    itemId: string,
    evaluation: TodoEvaluation,
    observations: Map<string, { tool_name: string; failed: number; evidence_metadata: string | null }>,
    acceptedAt: string,
    recorded: DependencyIndex | undefined
): void => {
    function refuse(index: number, reason: string): never {
      logger.debug(`[Evidence] fact not promoted task=${itemId} criterion=${index} reason=${reason}`)
      throw new Error(`criteria[${index}] ${reason}`)
    }
    const candidates = evaluation.criteria.flatMap((criterion, index) =>
      criterion.status === "passed" ? (criterion.reconciliation?.facts ?? []).map((fact) => ({ index, criterion, fact })) : [])
    for (const { index, criterion, fact } of candidates) {
    const observation = observations.get(fact.observationId)
    if (!observation || observation.failed !== 0) refuse(index, "fact references an unusable observation")
    if (!fact.symbol.trim() || !fact.path.trim() || !fact.sourceHash.trim()) refuse(index, "fact is missing its symbol, path, or fingerprint")
    if (!Number.isInteger(fact.startLine) || !Number.isInteger(fact.endLine) || fact.startLine < 1 || fact.endLine < fact.startLine) {
      refuse(index, "fact has an invalid line range")
    }
    if (!observationShows(observation, fact.path, fact.startLine, fact.endLine)) {
      refuse(index, "fact's line range is not fully shown by its cited observation")
    }
    if (fact.registeredTool !== undefined && !fact.registeredTool.trim()) refuse(index, "registered tool name is empty")
    const id = randomUUID()
      // The supersession is decided by this operation, so the pair it names is a recorded relationship.
      const prior = rows<{ observation_id: string }>(database, "SELECT observation_id FROM todo_accepted_evidence WHERE list_id = ? AND symbol = ? AND path = ? AND superseded_by IS NULL AND id <> ?", [listId, fact.symbol, fact.path, id])
    execute(database,
      "INSERT INTO todo_accepted_evidence(id, project_id, list_id, plan_id, plan_revision, item_id, criterion_index, criterion, observation_id, tool_name, symbol, path, start_line, end_line, source_hash, superseded_by, registered_tool, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
      [id, projectId, listId, plan.plan_id, plan.revision, itemId, index, criterion.criterion, fact.observationId, observation.tool_name, fact.symbol, fact.path, fact.startLine, fact.endLine, fact.sourceHash, fact.registeredTool ?? null, acceptedAt]
    )
    execute(database,
      "UPDATE todo_accepted_evidence SET superseded_by = ? WHERE list_id = ? AND symbol = ? AND path = ? AND superseded_by IS NULL AND id <> ?",
      [id, listId, fact.symbol, fact.path, id]
    )
    // A dependency is recorded only when an operation established it: the claim was reconciled against another
    // record's analysis, or this fact replaced an earlier one for the same symbol and path. Nothing is inferred
    // from a file name, a command string or a matching fingerprint.
    for (const supporting of criterion.reconciliation?.supportingObservationIds ?? []) recorded?.recordEdge({ derivedObservationId: fact.observationId, sourceObservationId: supporting, kind: "accepted_fact" }, acceptedAt)
    for (const previous of prior) recorded?.recordEdge({ derivedObservationId: fact.observationId, sourceObservationId: previous.observation_id, kind: "supersedes" }, acceptedAt)
    logger.debug(`[Evidence] promoted task=${itemId} criterion=${index} symbol=${fact.symbol} path=${fact.path} lines=${fact.startLine}-${fact.endLine} observation=${fact.observationId}`)
  }

}

/** A stored plan is closed when every task it still has is finished; its history stays, and new work may replace it. */
const intentPlanClosed = (database: Database, listId: string): boolean =>
  rows<{ open_tasks: number }>(database,
    `SELECT COUNT(*) AS open_tasks FROM todo_intent_tasks AS tasks JOIN todo_items AS items ON items.id = tasks.item_id
     WHERE tasks.list_id = ? AND tasks.active = 1 AND items.status NOT IN ('completed', 'cancelled')`, [listId])[0].open_tasks === 0

const latestActivation = (database: Database, listId: string, itemId: string): RequirementActivation | undefined => {
  const row = rows<{ id: string; item_id: string; kind: RequirementActivation["kind"]; list_revision: number; activated_at: number }>(database,
    "SELECT id, item_id, kind, list_revision, activated_at FROM todo_requirement_activations WHERE list_id = ? AND item_id = ? ORDER BY list_revision DESC LIMIT 1", [listId, itemId])[0]
  return row ? { id: row.id, itemId: row.item_id, kind: row.kind, listRevision: row.list_revision, activatedAt: row.activated_at } : undefined
}

/**
 * The references a set of observations recorded, resolved back to canonical paths through the roots
 * they were written under. They are the recorded identity; the boundary decides their state.
 */
const recordedSourceReferences = (
  database: Database,
  roots: SourceRoots,
  observationIds: string[]
): Map<string, RecordedSourceReference[]> => {
  const found = new Map<string, RecordedSourceReference[]>()
  if (!observationIds.length) return found
  const placeholders = observationIds.map(() => "?").join(", ")
  for (const row of rows<{ observation_id: string; root_id: string; path: string; role: SourceRole; content_hash: string | null; observed_version: string; editor_version: number | null }>(database,
    `SELECT observation_id, root_id, path, role, content_hash, observed_version, editor_version FROM observation_source WHERE observation_id IN (${placeholders}) ORDER BY observation_id, ordinal`,
    observationIds
  )) {
    found.set(row.observation_id, [...(found.get(row.observation_id) ?? []), {
      path: roots.canonicalPath({ rootId: row.root_id, path: row.path }),
      role: row.role,
      ...(row.content_hash === null ? {} : { contentHash: row.content_hash }),
      observedVersion: row.observed_version as ObservedVersion,
      ...(row.editor_version === null ? {} : { editorVersion: row.editor_version })
    }])
  }
  return found
}

/**
 * Stored tool results: for one task, for one plan, or for the whole project. A project-wide read
 * takes the records from every task and conversation that produced them, and each record keeps the
 * task that recorded it as provenance, as §2.2 requires.
 */
const retainedEvidenceFor = (
  database: Database,
  itemId: string,
  withContent: boolean,
  options: { sharedListId?: string; projectId?: string; path?: string; location?: SourceLocation; toolName?: string; limit?: number } = {}
): RetainedObservationEvidence[] => {
  const conditions: string[] = []
  const values: (string | number | null)[] = []
  if (options.projectId) {
    conditions.push("observations.project_id = ?")
    values.push(options.projectId)
    // Path identity is the root plus the root-relative path (§2.2), so a lookup that names a canonical
    // path outside the project home finds the same record.
    if (options.location) {
      conditions.push("EXISTS (SELECT 1 FROM observation_source AS source WHERE source.observation_id = observations.id AND source.root_id = ? AND source.path = ?)")
      values.push(options.location.rootId, options.location.path)
    } else if (options.path) {
      conditions.push("EXISTS (SELECT 1 FROM observation_source AS source WHERE source.observation_id = observations.id AND source.path = ?)")
      values.push(options.path)
    }
    if (options.toolName) {
      conditions.push("observations.tool_name = ?")
      values.push(options.toolName)
    }
  } else if (options.sharedListId) {
    conditions.push("observations.list_id = ? AND observations.item_id IN (SELECT item_id FROM todo_intent_tasks WHERE list_id = ? AND active = 1)")
    values.push(options.sharedListId, options.sharedListId)
  } else {
    conditions.push("observations.item_id = ?")
    values.push(itemId)
  }
  return rows<{ observation_id: string; project_id: string; observed_item_id: string | null; tool_name: string; arguments_json: string; failed: number; exit_code: number | null; observed_at: string; list_revision: number | null; retained: number | null; content: string | null; complete: number | null; original_chars: number | null; preserved_chars: number | null; metadata_json: string | null }>(database,
    "SELECT observations.id AS observation_id, observations.project_id AS project_id, observations.item_id AS observed_item_id, observations.tool_name, observations.arguments_json, observations.failed, observations.exit_code, observations.created_at AS observed_at, observations.list_revision, evidence.retained, " +
    (withContent ? "evidence.content" : "NULL AS content") +
    ", evidence.complete, evidence.original_chars, evidence.preserved_chars, evidence.metadata_json " +
    "FROM todo_tool_observations AS observations LEFT JOIN todo_tool_evidence AS evidence ON evidence.observation_id = observations.id " +
    `WHERE ${conditions.join(" AND ")} ` +
    "ORDER BY observations.list_revision, observations.created_at, observations.rowid" + (options.limit ? ` LIMIT ${options.limit}` : ""), values).map((row) => {
      const metadata = row.metadata_json
        ? JSON.parse(row.metadata_json) as { sources: EvidenceSource[]; hits: EvidenceHit[]; integrity?: ToolResultIntegrity; rawIntegrity?: ToolResultIntegrity }
        : { sources: [], hits: [] }
      const stored = storedOutcomeForObservation(database, row.project_id, row.observation_id)
      return {
        observationId: row.observation_id,
        ...(row.observed_item_id === null ? {} : { itemId: row.observed_item_id }),
        toolName: row.tool_name,
        arguments: JSON.parse(row.arguments_json) as Record<string, string>,
        failed: row.failed !== 0,
        ...(row.exit_code === null || row.exit_code === undefined ? {} : { exitCode: row.exit_code }),
        observedAt: row.observed_at,
        retained: row.retained === 1,
        complete: row.complete === 1,
        originalChars: row.original_chars ?? 0,
        preservedChars: row.preserved_chars ?? 0,
        ...(metadata.integrity ? { integrity: metadata.integrity } : {}),
        ...(metadata.rawIntegrity ? { rawIntegrity: metadata.rawIntegrity } : {}),
        ...(row.list_revision === null ? {} : { listRevision: row.list_revision }),
        content: withContent && row.retained === 1 ? row.content ?? undefined : undefined,
        sources: metadata.sources,
        hits: metadata.hits, ...(stored === undefined ? {} : { outcome: stored })
      }
    })
  }

const evidenceStatus = (entry: RetainedObservationEvidence | undefined): TodoToolEvidenceStatus => ({
  retained: entry?.retained ?? false,
  complete: entry?.complete ?? false,
  originalChars: entry?.originalChars ?? 0,
  preservedChars: entry?.preservedChars ?? 0,
  ...(entry?.integrity ? { integrity: entry.integrity } : {}),
  ...(entry?.rawIntegrity ? { rawIntegrity: entry.rawIntegrity } : {})
})

const enforceEvidenceBudget = (database: Database, listId: string, keepId: string, limitChars: number) => {
  let excess = (rows<{ total: number }>(database,
    "SELECT COALESCE(SUM(preserved_chars), 0) AS total FROM todo_tool_evidence WHERE list_id = ? AND retained = 1", [listId])[0]?.total ?? 0) - limitChars
  if (excess <= 0) return
  const candidates = rows<{ observation_id: string; preserved_chars: number }>(database,
    "SELECT observation_id, preserved_chars FROM todo_tool_evidence WHERE list_id = ? AND retained = 1 AND observation_id != ? ORDER BY created_at, observation_id", [listId, keepId])
  for (const candidate of candidates) {
    if (excess <= 0) break
    execute(database, "UPDATE todo_tool_evidence SET retained = 0, content = NULL WHERE observation_id = ?", [candidate.observation_id])
    excess -= candidate.preserved_chars
  }
}

const MAX_RELOCATION_CANDIDATES = 5
const MAX_HASH_MATCH_ROWS = 20

/** A documents.uri is a file: URI; decoding it without the editor gives the POSIX path the index stored. */
const recordedPathOfUri = (uri: string): string | undefined => {
  try {
    const parsed = new URL(uri)
    if (parsed.protocol !== "file:") return undefined
    // A drive root appears in a URI path as /C:/, which SourceRoots reads as the drive form.
    const path = decodeURIComponent(parsed.pathname)
    return /^\/([A-Za-z]:\/)/.test(path) ? path.slice(1) : path
  } catch {
    return undefined
  }
}

/** Stage 6's project reads are bounded, like every other lookup in the repository. */
const MAX_GIT_ROWS = 100

interface GitSessionRow {
  id: string
  project_id: string
  conversation_id: string | null
  task_id: string | null
  host_key: string
  repository_top: string
  head_before: string | null
  branch_before: string | null
  real_index_digest: string
  model_provider: string | null
  model_name: string | null
  restrictions_json: string
  created_at: string
}

interface GitOperationRow {
  id: string
  project_id: string
  session_id: string
  conversation_id: string | null
  task_id: string | null
  execution_id: string | null
  host_key: string
  invocation_id: string
  kind: string
  state: string
  repository_top: string
  request_json: string
  result_json: string
  observation_id: string | null
  created_at: string
  updated_at: string
}

interface GitOwnershipRow {
  id: string
  session_id: string
  operation_id: string | null
  path: string
  ownership: string
  confidence: string
  pre_digest: string | null
  post_digest: string | null
  hunk_json: string | null
  source_observation_id: string | null
  created_at: string
}

const optionalString = (value: string | null): string | undefined => (value === null || value === "" ? undefined : value)

const gitSessionOf = (row: GitSessionRow): StoredGitSession => {
  const conversationId = optionalString(row.conversation_id)
  const taskId = optionalString(row.task_id)
  return {
    id: row.id,
    projectId: row.project_id,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(taskId === undefined ? {} : { taskId }),
    hostKey: row.host_key,
    repositoryTop: row.repository_top,
    headBefore: row.head_before,
    branchBefore: row.branch_before,
    realIndexDigest: row.real_index_digest,
    model: { provider: optionalString(row.model_provider), name: optionalString(row.model_name) },
    restrictions: JSON.parse(row.restrictions_json) as GitTaskRestrictions,
    createdAt: row.created_at
  }
}

const gitOperationOf = (row: GitOperationRow): StoredGitOperation => {
  const conversationId = optionalString(row.conversation_id)
  const taskId = optionalString(row.task_id)
  const executionId = optionalString(row.execution_id)
  const observationId = optionalString(row.observation_id)
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(executionId === undefined ? {} : { executionId }),
    hostKey: row.host_key,
    invocationId: row.invocation_id,
    kind: row.kind as StoredGitOperation["kind"],
    state: row.state as StoredGitOperation["state"],
    repositoryTop: row.repository_top,
    request: JSON.parse(row.request_json) as Record<string, unknown>,
    result: JSON.parse(row.result_json) as Record<string, unknown>,
    ...(observationId === undefined ? {} : { observationId }),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

const gitOwnershipOf = (row: GitOwnershipRow): StoredGitOwnership => {
  const operationId = optionalString(row.operation_id)
  const preDigest = optionalString(row.pre_digest)
  const postDigest = optionalString(row.post_digest)
  const sourceObservationId = optionalString(row.source_observation_id)
  return {
    id: row.id,
    sessionId: row.session_id,
    ...(operationId === undefined ? {} : { operationId }),
    path: row.path,
    ownership: row.ownership as StoredGitOwnership["ownership"],
    confidence: row.confidence as StoredGitOwnership["confidence"],
    ...(preDigest === undefined ? {} : { preDigest }),
    ...(postDigest === undefined ? {} : { postDigest }),
    ...(row.hunk_json === null ? {} : { hunks: JSON.parse(row.hunk_json) as StoredGitOwnership["hunks"] }),
    ...(sourceObservationId === undefined ? {} : { sourceObservationId }),
    createdAt: row.created_at
  }
}


type RefusedGitSettlement = Extract<GitSettlement, { ok: false }>

/** A settlement that refused names what it did not change. */
const refusedSettlement = (code: RefusedGitSettlement["code"], summary: string, output: string): GitSettlement => ({ ok: false, code, executed: false, summary, output })

export class TodoRepository {
  private readonly sqlite: SqliteFile
  private readonly evidenceLimits: EvidenceStorageLimits
  private sourceRoots: SourceRoots | undefined
  private boundary: SourceValidityBoundary | undefined
  /** Stage 4's recorded dependency and event context. It reports what operations established; the boundary decides. */
  private recordedIndex: DependencyIndex | undefined
  /** The byte store for this project: what was captured, not what was fitted for display. */
  private evidenceStore: ProjectEvidenceStore | undefined
  /** The effective storage policy, read from the project's own config file. */
  private policySource: PolicySource | undefined
  /** What the host can tell the boundary: the documents its editor has open. A plain Node process has none, so every reference is disk content there. */
  private readonly hostSource: SourceBoundaryOptions
  /** The roots this repository was given. They scope a read; they never grant one. */
  private readonly rootsOf: () => readonly string[]
  /** The extension host this repository runs on, when its caller names one. */
  private readonly hostKey: string
  private homePath = ""
  // In-memory only: a scoring request in flight. Restarts clear it, and unscored items then read as not evaluated.
  private readonly pendingObservations = new Map<string, Set<string>>()

  constructor(
    databasePath: SqliteLocation,
    evidenceLimits: EvidenceStorageLimits = DEFAULT_EVIDENCE_STORAGE_LIMITS,
    roots: () => readonly string[] = () => [],
    source: SourceBoundaryOptions = {},
    access: { hostKey?: string } = {}
  ) {
    this.hostSource = source
    this.rootsOf = roots
    this.hostKey = access.hostKey ?? ""
    this.sqlite = new SqliteFile(databasePath, (database, home) => {
      const sourceRoots = new SourceRoots(database, home)
      // The roots scope an event; they never grant one, and a denied event names nothing it cannot name.
      this.recordedIndex = new DependencyIndex(database, sourceRoots, { authorized: (root) => root.kind === "home" || roots().map((entry) => toPosixPath(entry)).includes(root.locator) })
      this.sourceRoots = sourceRoots
      this.boundary = new SourceValidityBoundary({ ...source, roots: sourceRoots, recorded: this.recordedIndex })
      this.policySource = createPolicySource(home)
      this.homePath = home
      sourceRoots.home()
      for (const root of roots()) sourceRoots.register(root, rootLabelOf(root))
      this.evidenceStore = new ProjectEvidenceStore(this.sqlite, this.policySource, home)
    })
    this.evidenceLimits = evidenceLimits
  }

  initialize(): Promise<void> {
    return this.sqlite.initialize()
  }

  close(): void {
    this.sqlite.close()
    this.sourceRoots = undefined
    this.boundary = undefined
    this.recordedIndex = undefined
  }

  /**
   * The one place file validity is decided for this project's evidence. A reference is checked when it
   * is stored and again when it is read back, so no consumer decides validity with a reader of its own.
   */
  sourceValidity(): SourceValidityBoundary {
    if (!this.boundary) throw new Error("the project database is not open, so the validity boundary is unavailable")
    return this.boundary
  }

  /**
   * Stage 4's recorded context for this project: the edges an operation established and the events the host
   * reported. It records and reports; it decides no state, because the boundary stays the single decider.
   */
  dependencyIndex(): DependencyIndex {
    if (!this.recordedIndex) throw new Error("the project database is not open, so the dependency index is unavailable")
    return this.recordedIndex
  }

  /**
   * The read-only access service over the store and boundary this repository already owns. It decides scope
   * by project, host key and the roots this repository was given before any content is read, and it grants
   * nothing: a known observation id or a matching hash conveys no permission (Rule 7).
   */
  projectEvidenceStore(): ProjectEvidenceStore | undefined {
    return this.evidenceStore
  }

  databasePath(): string {
    return this.sqlite.filePath
  }

  evidenceAccess(request: ProjectEvidenceRequest): Promise<EvidenceAccess> {
    return this.accessScope(request).then((scope) => new ProjectEvidenceAccess(this.sqlite, scope, this.policySource!, this.homePath, { boundary: this.boundary }))
  }

  /** The scope a read is decided in, before any content is touched. It grants nothing by itself. */
  private async accessScope(request: ProjectEvidenceRequest): Promise<EvidenceAccessScope> {
    const project = await this.sqlite.read((database) => rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0])
    if (!project) throw new Error("the project database holds no project for this fingerprint, so no evidence can be read from it")
    const namedRoots = this.rootsOf().map((root) => toPosixPath(root))
    return {
      projectId: project.id,
      ...(this.hostKey === "" ? {} : { hostKey: this.hostKey }),
      roots: this.sourceRoots!,
      authorized: (root) => root.kind === "home" || namedRoots.includes(root.locator)
    }
  }

  /**
   * Stage 6's single-item favourite write (design §7). The scope decides project and conversation before
   * anything is written. A preference orders retention only: it decides no validity, no permission and no
   * storage outcome, and it never rewrites the record it points at.
   */
  favourites(request: TodoWriteRequest, options: FavouriteOptions = {}): Promise<FavouriteService> {
    assertWriter(request)
    return this.writeScope(request).then((scope) => new FavouriteService(this.sqlite, scope, options))
  }

  /** Stage 6's protection record for user requests and task intent (Rule 0). It records what a segment is; it decides no state.
   */
  protectedIntent(request: TodoWriteRequest): Promise<ProtectedIntent> {
    assertWriter(request)
    return this.writeScope(request).then((scope) => new ProtectedIntent(this.sqlite, scope, this.recordedIndex))
  }

  /** The project and conversation this call acts for. Identity is decided before anything is written; it grants nothing.
   */
  private async writeScope(request: TodoWriteRequest): Promise<FavouriteScope> {
    const project = await this.sqlite.read((database) => rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0])
    if (!project) throw new Error("the project database holds no project for this fingerprint, so nothing can be recorded here")
    return { projectId: project.id, conversationId: request.conversationId, writer: request.writer }
  }

  /**
   * Stage 5's explicit stale-to-current lookup (§4.4), reading through the same access service, boundary and
   * index this repository owns. A lookup grants nothing: the scope is decided before any content is read, a
   * record held by another project is refused without naming what it holds, and nothing outside the roots this
   * caller may read is named. The one read it performs is recorded as an observation with provenance to the
   * record the caller named, and the lookup itself is recorded as one access event - never as a copy of the
   * bytes it read, and never as evidence of evidence.
   */
  currentResolution(request: TodoWriteRequest, host: { refused?: (canonicalPath: string) => string | undefined } = {}): Promise<CurrentEvidenceResolver> {
    return this.accessScope(request).then((scope) => new CurrentEvidenceResolver({
      scope,
      access: new ProjectEvidenceAccess(this.sqlite, scope, this.policySource!, this.homePath, { boundary: this.boundary }),
      boundary: this.boundary!,
      index: this.recordedIndex!,
      store: (input, supersedesObservationId) => this.recordToolObservation(request, input).then(async (recorded) => {
        // The provenance link is recorded only for the relationship this lookup established.
        await this.sqlite.read(() => this.dependencyIndex().recordEdge({ derivedObservationId: recorded.id, sourceObservationId: supersedesObservationId, kind: "supersedes" }, now()))
        return recorded
      }),
      event: (arguments_, outcome, observationId) => this.recordLookupEvent(scope, observationId, "resolve_current", arguments_, outcome),
      refused: host.refused,
      projectOf: (identity) => this.projectOfRecord(identity)
    }))
  }

  /**
   * One access event for a lookup: what it asked for and what it answered, with no copy of the bytes.
   * An event attaches to a record that exists. An identity that names no observation row - a request id,
   * or an unknown one - is reported in the answer and is not stored as an event for a record that is not there.
   */
  private async recordLookupEvent(scope: EvidenceAccessScope, identity: string, operation: string, arguments_: Record<string, unknown>, outcome: string): Promise<void> {
    const row = await this.sqlite.read((database) => rows<{ id: string }>(database,
      "SELECT id FROM todo_tool_observations WHERE id = ? OR request_id = ?", [identity, identity])[0])
    if (row === undefined) return
    await this.sqlite.write((database) => execute(database,
      "INSERT INTO evidence_access_events(id, project_id, observation_id, operation, arguments_json, outcome, execution_id, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
      [randomUUID(), scope.projectId, row.id, operation, JSON.stringify(arguments_), outcome, now()]))
  }

  /** Which project holds a record. Read to decide refusal only: it names nothing the caller may not read. */
  private async projectOfRecord(identity: string): Promise<string | undefined> {
    const holder = await this.sqlite.read((database) => rows<{ project_id: string }>(database,
      "SELECT project_id FROM todo_tool_observations WHERE id = ? OR request_id = ?", [identity, identity])[0])
    return holder?.project_id
  }

  /**
   * Gives the records and facts a caller is about to return the states the boundary decided for the
   * references they recorded. A result that recorded no reference keeps no file validity.
   */
  private async assess(records: RetainedObservationEvidence[], facts: AcceptedFact[]): Promise<void> {
    const observationIds = [...new Set([...records.map((record) => record.observationId), ...facts.map((fact) => fact.observationId)])]
    if (!observationIds.length) return
    const references = await this.sqlite.read((database) => recordedSourceReferences(database, this.sourceRoots!, observationIds))
    const boundary = this.sourceValidity()
    for (const record of records) {
      const assessment = await boundary.classifyRecord(references.get(record.observationId) ?? [], record.observationId)
      record.validity = assessment
      if (assessment.class === undefined) continue
      record.class = assessment.class
    }
    for (const fact of facts) {
      const recorded = (references.get(fact.observationId) ?? []).find((reference) => samePath(reference.path, fact.path))
      // The version the read saw is part of the reference's identity, so the fact is judged against that same version.
      const observedVersion = recorded?.observedVersion ?? "disk"
      fact.observedVersion = observedVersion
      if (recorded?.editorVersion !== undefined) fact.editorVersion = recorded.editorVersion
      fact.validity = (await boundary.check({ path: fact.path, role: recorded?.role ?? "read", contentHash: fact.sourceHash, observedVersion })).validity
    }
  }

  getIntentTaskPlan(request: TodoListRequest): Promise<IntentTaskPlan | undefined> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return undefined
      const list = rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
      if (!list) return undefined
      const stored = rows<{ plan_id: string; revision: number; goal: string; constraints_json: string }>(
        database, "SELECT plan_id, revision, goal, constraints_json FROM todo_intent_plans WHERE list_id = ?", [list.id]
      )[0]
      if (!stored) return undefined
      const tasks = rows<{ task_id: string; title: string; details: string; dependencies_json: string; criteria_json: string }>(
        database,
        `SELECT tasks.task_id, items.title, items.details, tasks.dependencies_json, tasks.criteria_json
         FROM todo_intent_tasks AS tasks JOIN todo_items AS items ON items.id = tasks.item_id
         WHERE tasks.list_id = ? AND tasks.active = 1 ORDER BY items.sort_order, items.created_at`, [list.id]
      )
      return {
        planId: stored.plan_id,
        version: 1,
        revision: stored.revision,
        goal: stored.goal,
        constraints: JSON.parse(stored.constraints_json) as string[],
        tasks: tasks.map((task) => ({
          id: task.task_id,
          title: task.title,
          description: task.details,
          criteria: requiredCriteria(task.criteria_json),
          dependencies: JSON.parse(task.dependencies_json) as string[]
        }))
      }
    })
  }

  intentPlanClosed(request: TodoListRequest): Promise<boolean> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      return list ? intentPlanClosed(database, list.id) : false
    })
  }

  getIntentResult(request: TodoListRequest): Promise<unknown | undefined> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return undefined
      const list = rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
      if (!list) return undefined
      const stored = rows<{ intent_result_json: string }>(database, "SELECT intent_result_json FROM todo_intent_plans WHERE list_id = ?", [list.id])[0]
      return stored ? JSON.parse(stored.intent_result_json) as unknown : undefined
    })
  }

  synchronizeIntentPlan(request: TodoWriteRequest, candidate: unknown, intentResult: unknown): Promise<TodoListSnapshot> {
    assertWriter(request)
    const validation = validateIntentTaskPlan(candidate)
    if (!validation.plan) throw new Error("Invalid intent plan: " + validation.diagnostic)
    const plan = validation.plan
    const resultJson = JSON.stringify(intentResult)
    if (!resultJson || resultJson.length > 100_000) throw new Error("Intent result must be serializable and no larger than 100,000 characters")
    const answerJson = JSON.stringify(plan.answer ?? [])

    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const existing = rows<{
        plan_id: string; revision: number; goal: string; constraints_json: string; intent_result_json: string; answer_json: string
      }>(database, "SELECT plan_id, revision, goal, constraints_json, intent_result_json, answer_json FROM todo_intent_plans WHERE list_id = ?", [list.id])[0]
      // A closed plan is finished work: new work replaces it under a new planId, and its items and history stay.
      const replacing = !!existing && intentPlanClosed(database, list.id)
      if (existing && !replacing) {
        if (existing.plan_id !== plan.planId) throw new TodoConflictError("Intent plan ID changed for this conversation; preserve the existing planId when revising it")
        if (plan.revision < existing.revision) throw new TodoConflictError("Intent plan revision is older than the stored revision")
      }
      if (replacing && plan.revision <= existing.revision) {
        throw new TodoConflictError(`A plan replacing a completed plan needs a revision above ${existing.revision}`)
      }

      const priorTasks = rows<{
        task_id: string; item_id: string; dependencies_json: string; criteria_json: string | null; active: number
        title: string; details: string | null; sort_order: number
      }>(database,
        `SELECT tasks.task_id, tasks.item_id, tasks.dependencies_json, tasks.criteria_json, tasks.active,
                items.title, items.details, items.sort_order
         FROM todo_intent_tasks AS tasks JOIN todo_items AS items ON items.id = tasks.item_id
         WHERE tasks.list_id = ?`, [list.id])
      // Task identities of a replaced plan belong to finished items, so the new plan's tasks start new items.
      const priorById = new Map(priorTasks.filter(() => !replacing).map((task) => [task.task_id, task]))
      const unchanged = !!existing && !replacing && plan.revision === existing.revision
      if (unchanged) {
        if (existing.goal !== plan.goal || existing.constraints_json !== JSON.stringify(plan.constraints) || existing.answer_json !== answerJson) {
          throw new TodoConflictError("Intent plan definitions changed without increasing plan.revision")
        }
        if (priorTasks.filter((task) => task.active).length !== plan.tasks.length || plan.tasks.some((task) => {
          const prior = priorById.get(task.id)
          return !prior || !prior.active || prior.title !== task.title || prior.details !== task.description ||
            prior.dependencies_json !== JSON.stringify(task.dependencies) || prior.criteria_json !== criteriaJson(task.criteria)
        })) throw new TodoConflictError("Intent tasks changed without increasing plan.revision")
        execute(database, "UPDATE todo_intent_plans SET intent_result_json = ?, updated_at = ? WHERE list_id = ?", [resultJson, now(), list.id])
        return snapshotFor(database, list, request.includeCompleted, this.pendingObservations)
      }

      const createdAt = now()
      const itemIds = new Map<string, string>()
      for (const [index, task] of plan.tasks.entries()) {
        const prior = priorById.get(task.id)
        if (prior) {
          itemIds.set(task.id, prior.item_id)
        } else {
          const itemId = randomUUID()
          const order = rows<{ next_order: number }>(database, "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM todo_items WHERE list_id = ?", [list.id])[0].next_order
          execute(database,
            `INSERT INTO todo_items(id, list_id, title, details, status, verification, priority, created_by, source, sort_order, version, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'pending', 'not_checked', 'normal', 'model', 'intent_compiler', ?, 1, ?, ?)`,
            [itemId, list.id, task.title, task.description, order + index, createdAt, createdAt]
          )
          itemIds.set(task.id, itemId)
        }
      }

      execute(database, "UPDATE todo_intent_tasks SET active = 0 WHERE list_id = ?", [list.id])
      const userOrder = rows<{ max_order: number | null }>(database, "SELECT MAX(sort_order) AS max_order FROM todo_items WHERE list_id = ? AND source != 'intent_compiler'", [list.id])[0].max_order
      const firstPlanOrder = (userOrder ?? -1) + 1
      for (const [index, task] of plan.tasks.entries()) {
        const itemId = itemIds.get(task.id)!
        const prior = priorById.get(task.id)
        const desiredOrder = firstPlanOrder + index
        if (prior) {
          const changedDefinition = prior.title !== task.title || prior.details !== task.description || prior.sort_order !== desiredOrder
          if (changedDefinition) {
            execute(database, "UPDATE todo_items SET title = ?, details = ?, sort_order = ?, version = version + 1, updated_at = ? WHERE id = ?", [task.title, task.description, desiredOrder, createdAt, itemId])
          }
        }
        execute(database,
          `INSERT INTO todo_intent_tasks(list_id, task_id, item_id, dependencies_json, criteria_json, active)
           VALUES (?, ?, ?, ?, ?, 1)
           ON CONFLICT(list_id, task_id) DO UPDATE SET item_id = excluded.item_id,
             dependencies_json = excluded.dependencies_json, criteria_json = excluded.criteria_json, active = 1`,
          [list.id, task.id, itemId, JSON.stringify(task.dependencies), criteriaJson(task.criteria)]
        )
        execute(database, "DELETE FROM todo_dependencies WHERE item_id = ?", [itemId])
      }
      for (const task of plan.tasks) {
        const itemId = itemIds.get(task.id)!
        for (const dependency of task.dependencies) {
          execute(database, "INSERT INTO todo_dependencies(item_id, depends_on_item_id) VALUES (?, ?)", [itemId, itemIds.get(dependency)!])
        }
      }
      if (existing) {
        execute(database,
          "UPDATE todo_intent_plans SET plan_id = ?, revision = ?, goal = ?, constraints_json = ?, intent_result_json = ?, answer_json = ?, updated_at = ? WHERE list_id = ?",
          [plan.planId, plan.revision, plan.goal, JSON.stringify(plan.constraints), resultJson, answerJson, createdAt, list.id]
        )
      } else {
        execute(database,
          "INSERT INTO todo_intent_plans(list_id, plan_id, revision, goal, constraints_json, intent_result_json, answer_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [list.id, plan.planId, plan.revision, plan.goal, JSON.stringify(plan.constraints), resultJson, answerJson, createdAt]
        )
      }
      bumpList(database, list.id, undefined, "intent_plan_synchronized", "model", "intent-plan:" + plan.planId + ":" + plan.revision, {
        planId: plan.planId, revision: plan.revision, taskIds: plan.tasks.map((task) => task.id)
      })
      return snapshotFor(database, list, request.includeCompleted, this.pendingObservations)
    })
  }

  getActiveIntentContext(request: TodoListRequest): Promise<IntentPlanContext | undefined> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return undefined
      const list = rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
      if (!list) return undefined
      const plan = rows<{ plan_id: string; revision: number; goal: string; constraints_json: string; answer_json: string }>(
        database, "SELECT plan_id, revision, goal, constraints_json, answer_json FROM todo_intent_plans WHERE list_id = ?", [list.id]
      )[0]
      if (!plan) return undefined
      const tasks = rows<ItemRow & { task_id: string; dependencies_json: string; criteria_json: string | null }>(
        database,
        `SELECT items.id, items.list_id, items.parent_id, items.title, items.details, items.status, items.verification,
                items.priority, items.created_by, items.source, items.sort_order, items.blocked_reason, items.version,
                items.created_at, items.updated_at, tasks.task_id, tasks.dependencies_json, tasks.criteria_json
         FROM todo_intent_tasks AS tasks JOIN todo_items AS items ON items.id = tasks.item_id
         WHERE tasks.list_id = ? AND tasks.active = 1 ORDER BY items.sort_order, items.created_at`, [list.id]
      )
      const byId = new Map(tasks.map((task) => [task.task_id, task]))
      const current = tasks.find((task) => task.status === "in_progress") ?? tasks.find((task) =>
        task.status === "pending" && JSON.parse(task.dependencies_json as string).every((id: string) => byId.get(id)?.status === "completed")
      )
      if (!current) return undefined
      const dependencyIds = JSON.parse(current.dependencies_json as string) as string[]
      const evidence = rows<TodoEvidence>(database,
        "SELECT id, item_id AS itemId, kind, summary, result, created_at AS createdAt FROM todo_evidence WHERE item_id = ? ORDER BY created_at DESC LIMIT 3",
        [current.id]
      )
      const retainedEvidence = retainedEvidenceFor(database, current.id, false, { sharedListId: list.id })
      const observations = rows<{ id: string; itemId: string; toolName: string; arguments_json: string; output: string; failed: number; exitCode: number | null; createdAt: string; executionId: string | null }>(database,
        "SELECT id, item_id AS itemId, tool_name AS toolName, arguments_json, output, failed, exit_code AS exitCode, created_at AS createdAt, execution_id AS executionId FROM todo_tool_observations WHERE item_id = ? ORDER BY created_at DESC, rowid DESC", [current.id]
      ).map((observation) => ({
        id: observation.id, itemId: observation.itemId, toolName: observation.toolName,
        arguments: JSON.parse(observation.arguments_json) as Record<string, string>, output: observation.output,
        failed: observation.failed !== 0, exitCode: observation.exitCode ?? undefined, createdAt: observation.createdAt,
        executionId: observation.executionId ?? undefined,
        evidence: evidenceStatus(retainedEvidence.find((entry) => entry.observationId === observation.id))
      }))
      const lastEvaluation = rows<{ evaluation_json: string }>(database,
        "SELECT evaluation_json FROM todo_evaluations WHERE item_id = ? ORDER BY created_at DESC LIMIT 1", [current.id])[0]
      return {
        planId: plan.plan_id,
        revision: plan.revision,
        goal: plan.goal,
        constraints: JSON.parse(plan.constraints_json) as string[],
        answer: JSON.parse(plan.answer_json) as AnswerRequirement[],
        task: itemOf(current),
        planTaskId: current.task_id,
        criteria: requiredCriteria(current.criteria_json),
        dependencies: dependencyIds.flatMap((id) => {
          const dependency = byId.get(id)
          return dependency ? [{ id, title: dependency.title, status: dependency.status }] : []
        }),
        evidence,
        observations,
        lastEvaluation: lastEvaluation ? JSON.parse(lastEvaluation.evaluation_json) as TodoEvaluation : undefined
      }
    })
  }

  getPlanOutline(request: TodoListRequest): Promise<IntentPlanOutline | undefined> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return undefined
      const list = rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
      if (!list) return undefined
      const plan = rows<{ plan_id: string; revision: number; goal: string }>(
        database, "SELECT plan_id, revision, goal FROM todo_intent_plans WHERE list_id = ?", [list.id]
      )[0]
      if (!plan) return undefined
      const tasks = rows<{ task_id: string; id: string; title: string; status: TodoStatus; verification: TodoVerification; version: number; blocked_reason: string | null; dependencies_json: string }>(
        database,
        `SELECT tasks.task_id, items.id, items.title, items.status, items.verification, items.version, items.blocked_reason, tasks.dependencies_json
         FROM todo_intent_tasks AS tasks JOIN todo_items AS items ON items.id = tasks.item_id
         WHERE tasks.list_id = ? AND tasks.active = 1 ORDER BY items.sort_order, items.created_at`, [list.id]
      )
      const byTaskId = new Map(tasks.map((task) => [task.task_id, task]))
      const membership = planMembership(database, list.id)
      return {
        planId: plan.plan_id,
        revision: plan.revision,
        goal: plan.goal,
        tasks: tasks.map((task) => {
          const latest = rows<{ evaluation_json: string }>(database,
            "SELECT evaluation_json FROM todo_evaluations WHERE item_id = ? ORDER BY created_at DESC LIMIT 1", [task.id])[0]
          const evaluation = latest ? JSON.parse(latest.evaluation_json) as TodoEvaluation : undefined
          const dependencies = JSON.parse(task.dependencies_json) as string[]
          return {
            taskId: task.task_id,
            itemId: task.id,
            title: task.title,
            status: task.status,
            verification: task.verification,
            version: task.version,
            blockedReason: task.blocked_reason ?? undefined,
            unmetCriteria: evaluation?.criteria.filter((criterion) => criterion.status !== "passed").map((criterion) => criterion.criterion) ?? [],
            problems: evaluation?.problems ?? [],
            awaitingDependencies: dependencies
              .map((id) => byTaskId.get(id))
              .filter((dependency) => dependency !== undefined && dependency.status !== "completed")
              .map((dependency) => dependency!.title)
          }
        }),
        children: [...membership.items.values()]
          .filter((item) => item.parent_id && !membership.tasks.has(item.id) && membership.planTaskOf.has(item.id))
          .map((item): IntentPlanOutlineChild => ({ itemId: item.id, parentItemId: item.parent_id!, title: item.title, status: item.status }))
      }
    })
  }

  /**
   * Failed tool operations recorded against the active plan's tasks in this conversation, oldest first. Observations of
   * tasks a later plan revision or replacement dropped stay in storage but are not part of the current plan's report.
   */
  /** Failed operations of one execution only. Failures recorded by other executions remain stored but are not reported here. */
  failedToolOperations(request: TodoListRequest, executionId: string): Promise<string[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      const list = rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
      if (!list) return []
      return rows<{ tool_name: string; arguments_json: string; exit_code: number | null; output: string }>(database,
        `SELECT tool_name, arguments_json, exit_code, output FROM todo_tool_observations
         WHERE list_id = ? AND failed = 1 AND execution_id = ? AND item_id IN (SELECT item_id FROM todo_intent_tasks WHERE list_id = ? AND active = 1)
         ORDER BY created_at ASC`, [list.id, executionId, list.id]
      ).map((row) => {
        const args = displayArguments(JSON.parse(row.arguments_json) as Record<string, unknown>)
        const target = typeof args.path === "string" ? args.path : JSON.stringify(args).slice(0, 160)
        const exit = row.exit_code === null ? "" : ` (exit ${row.exit_code})`
        return `${row.tool_name} ${target}${exit}: ${row.output.replace(/\s+/g, " ").slice(0, 160)}`
      })
    })
  }

  getReviewPackages(request: TodoListRequest, options: { includeOpen?: boolean } = {}): Promise<TodoReviewPackage[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return { packages: [], records: [], facts: [] }
      const list = rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
      if (!list) return { packages: [], records: [], facts: [] }
      const plan = rows<{ plan_id: string; revision: number; goal: string; constraints_json: string }>(database, "SELECT plan_id, revision, goal, constraints_json FROM todo_intent_plans WHERE list_id = ?", [list.id])[0]
      if (!plan) return { packages: [], records: [], facts: [] }
      const tasks = rows<ItemRow & { task_id: string; dependencies_json: string; criteria_json: string | null }>(
        database,
        "SELECT items.id, items.list_id, items.parent_id, items.title, items.details, items.status, items.verification, items.priority, items.created_by, items.source, items.sort_order, items.blocked_reason, items.version, items.created_at, items.updated_at, tasks.task_id, tasks.dependencies_json, tasks.criteria_json " +
          "FROM todo_intent_tasks AS tasks JOIN todo_items AS items ON items.id = tasks.item_id " +
          "WHERE tasks.list_id = ? AND tasks.active = 1 ORDER BY items.sort_order, items.created_at",
        [list.id]
      )
      const taskMap = new Map(tasks.map((task) => [task.task_id, task]))
      const acceptedEvidence = acceptedFactsFor(database, list.project_id)
      const symbolAliases = symbolAliasesFor(database, list.project_id)
      const reviewable = (status: string) => status === "in_review" || (options.includeOpen === true && (status === "pending" || status === "in_progress"))
      const records: RetainedObservationEvidence[] = []
      const packages = tasks.filter((task) => reviewable(task.status)).map((row) => {
        const evidence = rows<TodoEvidence>(database,
          "SELECT id, item_id AS itemId, kind, summary, result, created_at AS createdAt FROM todo_evidence WHERE item_id = ? ORDER BY created_at DESC LIMIT 10", [row.id])
        // Candidates are the project's records, not only this plan's: the task that recorded each one stays as its provenance.
        const retainedEvidence = retainedEvidenceFor(database, row.id, true, { projectId: list.project_id })
        records.push(...retainedEvidence)
        const observations = rows<{ id: string; itemId: string | null; toolName: string; arguments_json: string; output: string; failed_number: number; exitCode: number | null; createdAt: string }>(database,
          "SELECT observations.id, observations.item_id AS itemId, observations.tool_name AS toolName, observations.arguments_json, observations.output, observations.failed AS failed_number, observations.exit_code AS exitCode, observations.created_at AS createdAt FROM todo_tool_observations AS observations WHERE observations.project_id = ? ORDER BY observations.created_at DESC, observations.rowid DESC", [list.project_id]
        ).map((observation) => ({
          id: observation.id,
          ...(observation.itemId === null ? {} : { itemId: observation.itemId }),
          toolName: observation.toolName,
          arguments: JSON.parse(observation.arguments_json) as Record<string, string>,
          output: observation.output,
          failed: observation.failed_number !== 0,
          exitCode: observation.exitCode ?? undefined,
          createdAt: observation.createdAt,
          evidence: evidenceStatus(retainedEvidence.find((entry) => entry.observationId === observation.id))
        }))
        const dependencyIds = JSON.parse(row.dependencies_json) as string[]
        const lastEvaluation = rows<{ evaluation_json: string }>(database,
          "SELECT evaluation_json FROM todo_evaluations WHERE item_id = ? ORDER BY created_at DESC LIMIT 1", [row.id])[0]
        return {
          projectFingerprint: request.projectFingerprint,
          conversationId: request.conversationId,
          planId: plan.plan_id,
          planRevision: plan.revision,
          goal: plan.goal,
          constraints: JSON.parse(plan.constraints_json) as string[],
          planTaskId: row.task_id,
          task: itemOf(row),
          criteria: requiredCriteria(row.criteria_json),
          dependencies: dependencyIds.flatMap((id) => {
            const dependency = taskMap.get(id)
            return dependency ? [{ id, title: dependency.title, status: dependency.status }] : []
          }),
          evidence,
          observations,
          retainedEvidence,
          acceptedEvidence,
          symbolAliases,
          requirementActivation: latestActivation(database, list.id, row.id),
          lastEvaluation: lastEvaluation ? JSON.parse(lastEvaluation.evaluation_json) as TodoEvaluation : undefined
        }
      })
      return { packages, records, facts: acceptedEvidence }
    }).then(async (found) => {
      await this.assess(found.records, found.facts)
      return found.packages
    })
  }

  /** Retained output of every observation for this conversation's active plan, completed tasks included. */
  listIntentEvidence(request: TodoListRequest): Promise<RetainedObservationEvidence[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      const list = rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
      if (!list) return []
      return retainedEvidenceFor(database, "", true, { sharedListId: list.id })
    }).then(async (records) => this.assess(records, []).then(() => records))
  }
  /**
   * Stored observations anywhere in this project, from whichever task or conversation produced them.
   * Each record names the task and conversation that recorded it; those are provenance, not the scope of
   * what a criterion may use.
   */
  projectObservations(request: ProjectEvidenceRequest, options: { path?: string; toolName?: string; limit?: number } = {}): Promise<RetainedObservationEvidence[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      // A path is named the way the model names it: a canonical string, resolved through the same roots the writer used.
      const location = options.path === undefined ? undefined : this.sourceRoots?.fromCanonical(options.path)
      return retainedEvidenceFor(database, "", false, { projectId: project.id, ...(location === undefined ? {} : { location }), toolName: options.toolName, limit: options.limit })
    }).then(async (records) => this.assess(records, []).then(() => records))
  }

  /**
   * Where the content a reference names may be now, proposed by the shared database. Nothing here
   * rewrites history: the paths a move observation named stay as they were recorded, and an index row
   * with the same fingerprint is only a candidate. Identical content at different paths stays separate,
   * candidates are deduplicated, none is chosen over another, and the reference's own path is never its
   * own candidate.
   */
  findRelocationCandidates(reference: { path: string; contentHash: string }): Promise<RelocationCandidate[]> {
    const canonical = reference.path.trim()
    if (!canonical) return Promise.resolve([])
    return this.sqlite.read((database) => {
      const roots = this.sourceRoots!
      const location = roots.fromCanonical(canonical)
      const own = roots.canonicalPath(location)
      const seen = new Set<string>()
      const candidates: RelocationCandidate[] = []
      const add = (path: string, source: RelocationSource): void => {
        if (path === own || seen.has(path)) return
        seen.add(path)
        candidates.push({ path, source })
      }
      for (const row of rows<{ root_id: string; path: string }>(database,
        "SELECT moved_to.root_id, moved_to.path FROM observation_source AS moved_from JOIN observation_source AS moved_to ON moved_to.observation_id = moved_from.observation_id WHERE moved_from.role = 'moved_from' AND moved_from.root_id = ? AND moved_from.path = ? AND moved_to.role = 'moved_to' ORDER BY moved_from.observation_id, moved_to.ordinal",
        [location.rootId, location.path])) add(roots.canonicalPath({ rootId: row.root_id, path: row.path }), "recorded_move")
      const hash = reference.contentHash.trim()
      if (hash) for (const row of rows<{ uri: string }>(database,
        `SELECT uri FROM documents WHERE fingerprint = ? AND skip_reason IS NULL AND error IS NULL ORDER BY uri LIMIT ${MAX_HASH_MATCH_ROWS}`, [hash])) {
        const absolute = recordedPathOfUri(row.uri)
        if (absolute !== undefined) add(roots.canonicalPath(roots.locate(absolute)), "matching_hash")
      }
      return candidates.slice(0, MAX_RELOCATION_CANDIDATES)
    })
  }

  recordToolObservation(request: TodoWriteRequest, input: TodoToolObservationInput): Promise<RecordedObservation> {
    assertWriter(request)
    validateRequestId(input.requestId)
    const toolName = input.toolName.trim()
    if (!toolName || toolName.length > 120) throw new Error("Tool observation has an invalid tool name")
    const output = redactEvidence(input.output).slice(0, MAX_EVIDENCE_TEXT)
    const arguments_ = Object.fromEntries(Object.entries(input.arguments).map(([key, value]) => [key, redactEvidence(value)]))
    const preserved = input.evidenceOutput === undefined ? undefined : preserveEvidence(input.evidenceOutput, input.integrity, input.rawIntegrity)
    // The bytes are recorded as the tool produced them, before any fitting; the fitted copy is what the model saw.
    const captured = input.capture ?? textCapture({
      toolName,
      arguments: arguments_,
      text: input.evidenceOutput ?? output,
      failed: input.failed,
      requestId: input.requestId,
      ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
      ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
      ...(input.error === undefined ? {} : { error: input.error }),
      ...(input.executed === undefined ? {} : { executed: input.executed }),
      ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
      ...(input.finishedAt === undefined ? {} : { finishedAt: input.finishedAt })
    })
    return this.sqlite.initialize().then(() => this.evidenceStore!.policy()).then((reading) => {
      if (reading.state === "invalid") throw new Error(`${reading.path}: ${reading.reason}`)
      const policy = reading.reading.policy
      return this.sqlite.write((database) => {
        const list = ensureList(database, request)
        const prior = rows<{ id: string; itemId: string; toolName: string; arguments_json: string; output: string; failed: number; exitCode: number | null; createdAt: string }>(database,
          "SELECT id, item_id AS itemId, tool_name AS toolName, arguments_json, output, failed, exit_code AS exitCode, created_at AS createdAt FROM todo_tool_observations WHERE project_id = ? AND request_id = ?", [list.project_id, input.requestId])[0]
        if (prior) {
          const priorEvidence = rows<{ retained: number; complete: number; original_chars: number; preserved_chars: number; metadata_json: string | null }>(database,
            "SELECT retained, complete, original_chars, preserved_chars, metadata_json FROM todo_tool_evidence WHERE observation_id = ?", [prior.id])[0]
          const priorMetadata = priorEvidence?.metadata_json
            ? JSON.parse(priorEvidence.metadata_json) as { integrity?: ToolResultIntegrity; rawIntegrity?: ToolResultIntegrity }
            : {}
          // A replayed result is checked against the source it names, as every stored reference is. The same request
          // answers with the same observation and outcome: no second row, and nothing is run again.
          return {
            observation: {
              ...prior,
              arguments: JSON.parse(prior.arguments_json) as Record<string, string>,
              failed: prior.failed !== 0,
              exitCode: prior.exitCode ?? undefined,
              evidence: priorEvidence && {
                retained: priorEvidence.retained === 1,
                complete: priorEvidence.complete === 1,
                originalChars: priorEvidence.original_chars,
                preservedChars: priorEvidence.preserved_chars,
                ...(priorMetadata.integrity ? { integrity: priorMetadata.integrity } : {}),
                ...(priorMetadata.rawIntegrity ? { rawIntegrity: priorMetadata.rawIntegrity } : {})
              },
              ...(storedOutcomeForObservation(database, list.project_id, prior.id) === undefined ? {} : { outcome: storedOutcomeForObservation(database, list.project_id, prior.id) })
            },
            references: recordedSourceReferences(database, this.sourceRoots!, [prior.id]).get(prior.id) ?? []
          }
        }
        // A result is evidence for the project, not for the task that happened to be active: a task ID, a plan or a
        // TODO list is provenance here, so a chat with no plan still records what its tools actually did.
        const references: ObservedSourceReference[] = (input.sources ?? preserved?.sources ?? []).map((reference) => ({ role: "read", observedVersion: "disk", ...reference }))
        const retain = preserved !== undefined && preserved.preservedChars <= this.evidenceLimits.listChars
        const observationId = randomUUID()
        const recordedAt = now()
        execute(database,
          "INSERT INTO todo_tool_observations(id, project_id, list_id, item_id, request_id, tool_name, arguments_json, output, failed, exit_code, created_at, list_revision, execution_id, executed, call_id, host_key, started_at, finished_at, error_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', ?, ?, ?)",
          [observationId, list.project_id, list.id, input.itemId ?? null, input.requestId, toolName, JSON.stringify(arguments_), output, input.failed ? 1 : 0, input.exitCode ?? null, recordedAt, bumpList(database, list.id, input.itemId, "tool_observed", "system", input.requestId, { toolName, failed: input.failed, exitCode: input.exitCode }), input.executionId ?? null,
            captured.executed ? 1 : 0, captured.startedAt, captured.finishedAt ?? null, captured.error === undefined ? null : "refused_before_execution"])
        const stored = this.evidenceStore!.recordInTransaction(database, captured, { projectId: list.project_id, listId: list.id, ...(input.itemId === undefined ? {} : { itemId: input.itemId }) }, policy)
        execute(database, "UPDATE todo_tool_observations SET outcome_id = ? WHERE id = ?", [stored.outcomeId, observationId])
        const payload = stored.streams.find((state) => state.stream === "payload") ?? stored.streams[0]
        const measuredIntegrity = preserved?.integrity && {
          ...preserved.integrity,
          ...(payload ? { capture: { originalBytes: payload.originalBytes, capturedBytes: payload.capturedBytes, storedBytes: payload.storedBytes, redaction: payload.redaction, encoding: payload.encoding } } : {}),
          ...(stored.streams.some((state) => state.gapReason !== undefined) ? { gaps: stored.streams.filter((state) => state.gapReason !== undefined).map((state) => ({ stream: state.stream, reason: state.gapReason === "storage_error" ? "failure" : state.gapReason as ResultGap["reason"], fromByte: 0, toByte: state.originalBytes })) } : {})
        }
        const evidence: TodoToolEvidenceStatus | undefined = preserved && {
          retained: retain,
          complete: preserved.complete,
          originalChars: preserved.originalChars,
          preservedChars: preserved.preservedChars,
          ...(measuredIntegrity ? { integrity: measuredIntegrity } : {}),
          ...(preserved.rawIntegrity ? { rawIntegrity: preserved.rawIntegrity } : {})
        }
        if (preserved) {
          execute(database, "INSERT INTO todo_tool_evidence(observation_id, list_id, content, retained, complete, original_chars, preserved_chars, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [observationId, list.id, retain ? preserved.content : null, retain ? 1 : 0, preserved.complete ? 1 : 0, preserved.originalChars, preserved.preservedChars, JSON.stringify({ sources: preserved.sources, hits: preserved.hits, integrity: measuredIntegrity, rawIntegrity: preserved.rawIntegrity }), recordedAt])
          this.sourceRoots?.recordObservationSources(observationId, references, preserved.hits ?? [], recordedAt)
          enforceEvidenceBudget(database, list.id, observationId, this.evidenceLimits.listChars)
        }
        // Evidence does not change the task's content or status, so it does not bump its version: an unrelated observation
        // made during review must not invalidate that review. The list revision above records it for review packages.
        logTodoEvent("todo.evidence.recorded", { operation_id: list.id, item_id: input.itemId ?? null, tool_name: toolName, failed: input.failed, exit_code: input.exitCode ?? null, request_id: input.requestId }, input.failed ? "info" : "debug")
        // Storage is where a reference is first checked; a fingerprint that does not match the source it names is reported as stale, and the record is kept as history.
        const observation: TodoToolObservation = { id: observationId, itemId: input.itemId, toolName, arguments: arguments_, output, failed: input.failed, exitCode: input.exitCode, createdAt: recordedAt, evidence, executionId: input.executionId }
        return {
          observation: { ...observation, outcome: stored },
          references
        }
      })
    }).then(async (stored) => {
      // The class is decided at storage by the same boundary, from what the index recorded for this record. The
      // audit column keeps what was decided then; it is never authority, because a later read decides again.
      const classified = await this.sourceValidity().classifyRecord(stored.references, stored.observation.id)
      return this.sqlite.write((database) => {
        execute(database, "UPDATE todo_tool_observations SET validity_class = ? WHERE id = ?", [classified.class ?? null, stored.observation.id])
        return { ...stored.observation, validity: classified, ...(classified.class === undefined ? {} : { class: classified.class }) }
      })
    })
  }

  /**
   * Records an editor mutation before it is dispatched. Historical operations are evidence only and never
   * authorize or prohibit this insert.
   */
  beginEditOperation(request: TodoWriteRequest, input: EditOperationInput): Promise<EditOperationRecord> {
    assertWriter(request)
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      if (input.itemId !== undefined) {
        const intentTask = rows<{ task_id: string }>(database, "SELECT task_id FROM todo_intent_tasks WHERE item_id = ? AND list_id = ? AND active = 1", [input.itemId, list.id])[0]
        if (!intentTask) throw new Error("Edit operations are limited to active Intent tasks")
      }
      const timestamp = Date.now()
      const record: EditOperationRecord = { ...input, status: "dispatched", detail: "", createdAt: timestamp, updatedAt: timestamp }
      execute(database, "INSERT INTO todo_edit_operations(id, list_id, item_id, owner_id, target, mode, pre_digest, post_digest, status, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [record.id, list.id, record.itemId ?? null, record.ownerId ?? null, record.target, record.mode, record.preDigest, record.postDigest, record.status, record.detail, record.createdAt, record.updatedAt])
      if (input.ownerId) {
        execute(database,
          "INSERT INTO todo_events(id, list_id, item_id, list_revision, event_type, actor, request_id, payload_json, created_at) VALUES (?, ?, NULL, ?, 'edit_owner_heartbeat', 'system', ?, ?, ?)",
          [randomUUID(), list.id, list.revision, "edit-owner-" + input.ownerId, JSON.stringify({ ownerId: input.ownerId, sessionId: request.conversationId }), now()])
      }
      return record
    })
  }

  heartbeatEditOwner(request: TodoWriteRequest, ownerId: string, sessionId?: string): Promise<void> {
    assertWriter(request)
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      execute(database,
        "INSERT INTO todo_events(id, list_id, item_id, list_revision, event_type, actor, request_id, payload_json, created_at) VALUES (?, ?, NULL, ?, 'edit_owner_heartbeat', 'system', ?, ?, ?)",
        [randomUUID(), list.id, list.revision, "edit-owner-" + ownerId, JSON.stringify({ ownerId, sessionId: sessionId ?? request.conversationId }), now()])
    })
  }

  terminateEditOwner(request: TodoWriteRequest, ownerId: string, reason: string): Promise<void> {
    assertWriter(request)
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      execute(database,
        "INSERT INTO todo_events(id, list_id, item_id, list_revision, event_type, actor, request_id, payload_json, created_at) VALUES (?, ?, NULL, ?, 'edit_owner_terminated', 'system', ?, ?, ?)",
        [randomUUID(), list.id, list.revision, "edit-owner-" + ownerId, JSON.stringify({ ownerId, sessionId: request.conversationId, reason: reason.slice(0, 500) }), now()])
    })
  }

  /**
   * Moves a dispatched operation to a terminal status. The update applies only while the operation is still dispatched,
   * so a late settlement cannot overwrite a reconciliation that already decided the outcome.
   */
  settleEditOperation(request: TodoWriteRequest, operationId: string, status: Exclude<EditOperationStatus, "dispatched">, detail: string): Promise<boolean> {
    assertWriter(request)
    return this.sqlite.write((database) => {
      const list = findList(database, request)
      if (!list) return false
      return execute(database, "UPDATE todo_edit_operations SET status = ?, detail = ?, updated_at = ? WHERE id = ? AND list_id = ? AND status = 'dispatched'",
        [status, detail.slice(0, 500), Date.now(), operationId, list.id]).changes === 1
    })
  }

  /**
   * Reports unresolved edit evidence on the target in any conversation of this project. This lookup is audit-only;
   * it does not authorize or prohibit a future edit.
   */
  findUnresolvedEditTarget(request: TodoListRequest, target: string): Promise<{ operationId: string; conversationId: string | null } | undefined> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return undefined
      const unresolved = unresolvedEditTarget(database, project.id, target)
      return unresolved ? { operationId: unresolved.id, conversationId: unresolved.conversationId } : undefined
    })
  }

  listDispatchedEditOperations(request: TodoListRequest): Promise<EditOperationRecord[]> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      if (!list) return []
      return rows<EditOperationRow>(database,
        "SELECT id, item_id AS itemId, owner_id AS ownerId, target, mode, pre_digest AS preDigest, post_digest AS postDigest, status, detail, created_at AS createdAt, updated_at AS updatedAt FROM todo_edit_operations WHERE list_id = ? AND status = 'dispatched' ORDER BY created_at, id", [list.id])
        .map(toEditOperationRecord)
    })
  }

  /**
   * Lists unresolved operations across every conversation of the project. Operations are host-owned, so another
   * conversation's record is visible for reconciliation and blocking, but is never replayed or re-owned here.
   */
  listUnresolvedEditOperations(request: TodoListRequest): Promise<UnresolvedEditOperation[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      return rows<EditOperationRow & { conversationId: string | null }>(database,
        "SELECT e.id AS id, e.item_id AS itemId, e.owner_id AS ownerId, e.target AS target, e.mode AS mode, e.pre_digest AS preDigest, e.post_digest AS postDigest, e.status AS status, e.detail AS detail, e.created_at AS createdAt, e.updated_at AS updatedAt, l.conversation_id AS conversationId FROM todo_edit_operations e JOIN todo_lists l ON l.id = e.list_id WHERE l.project_id = ? AND e.status IN ('dispatched','diverged') ORDER BY e.created_at, e.id", [project.id])
        .map((row) => {
          const list = rows<{ id: string }>(database, "SELECT id FROM todo_lists WHERE project_id = ? AND id = (SELECT list_id FROM todo_edit_operations WHERE id = ?)", [project.id, row.id])[0]
          const liveness = editOwnerLiveness(database, list?.id ?? "", row.ownerId ?? undefined)
          return {
            ...toEditOperationRecord(row),
            status: row.status as "dispatched" | "diverged",
            conversationId: row.conversationId,
            ...liveness
          }
        })
    })
  }

  /**
   * Moves an unresolved operation to its reconciled outcome only if it still has the status the caller decided from.
   * Two reconcilers that observed the same status race on this compare-and-set, and exactly one of them wins.
   */
  settleProjectEditOperation(request: TodoListRequest, operationId: string, expected: "dispatched" | "diverged", status: Exclude<EditOperationStatus, "dispatched" | "succeeded" | "failed">, detail: string): Promise<boolean> {
    return this.sqlite.write((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return false
      return execute(database, "UPDATE todo_edit_operations SET status = ?, detail = ?, updated_at = ? WHERE id = ? AND status = ? AND list_id IN (SELECT id FROM todo_lists WHERE project_id = ?)",
        [status, detail.slice(0, 500), Date.now(), operationId, expected, project.id]).changes === 1
    })
  }

  /**
   * Explicitly records a supersession decision after host-side or user recovery.
   * The operation row is never deleted or rewritten: this terminal status is paired with an audit event
   * that says exactly why it was superseded and does not claim the original mutation occurred.
   */
  supersedeProjectEditOperation(
    request: TodoListRequest,
    operationId: string,
    expected: "dispatched" | "diverged",
    decision: "reconciled_absent" | "reconciled_applied",
    reason: string,
    provenance: string
  ): Promise<boolean> {
    return this.sqlite.write((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return false
      const operation = rows<{ listId: string; ownerId: string | null; target: string; status: EditOperationStatus }>(database,
        "SELECT e.list_id AS listId, e.owner_id AS ownerId, e.target AS target, e.status AS status FROM todo_edit_operations e JOIN todo_lists l ON l.id = e.list_id WHERE e.id = ? AND l.project_id = ?",
        [operationId, project.id])[0]
      if (!operation || operation.status !== expected) return false
      if (editOwnerLiveness(database, operation.listId, operation.ownerId ?? undefined).ownerLiveness === "live") return false
      const updated = execute(database,
        "UPDATE todo_edit_operations SET status = ?, detail = ?, updated_at = ? WHERE id = ? AND status = ?",
        [decision, reason.slice(0, 500), Date.now(), operationId, expected]).changes === 1
      if (!updated) return false
      execute(database,
        "INSERT INTO todo_events(id, list_id, item_id, list_revision, event_type, actor, request_id, payload_json, created_at) VALUES (?, ?, NULL, (SELECT revision FROM todo_lists WHERE id = ?), 'edit_operation_recovery_decision', 'system', ?, ?, ?)",
        [randomUUID(), operation.listId, operation.listId, "recovery-" + operationId, JSON.stringify({
          operationId,
          target: operation.target,
          previousStatus: expected,
          decision,
          reason: reason.slice(0, 500),
          provenance: provenance.slice(0, 500)
        }), now()])
      return true
    })
  }

  listEditOperationRecoveryHistory(request: TodoListRequest, operationId?: string): Promise<EditOperationRecoveryAudit[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      return rows<{ id: string; payloadJson: string; createdAt: string }>(database,
        `SELECT ev.id AS id, ev.payload_json AS payloadJson, ev.created_at AS createdAt
         FROM todo_events ev
         JOIN todo_lists l ON l.id = ev.list_id
         WHERE l.project_id = ? AND ev.event_type = 'edit_operation_recovery_decision'
         ORDER BY ev.created_at DESC, ev.id`,
        [project.id])
        .flatMap((row) => {
          try {
            const payload = JSON.parse(row.payloadJson) as {
              operationId?: unknown
              target?: unknown
              previousStatus?: unknown
              decision?: unknown
              reason?: unknown
              provenance?: unknown
            }
            if (operationId && payload.operationId !== operationId) return []
            if (typeof payload.operationId !== "string" ||
                typeof payload.target !== "string" ||
                (payload.previousStatus !== "dispatched" && payload.previousStatus !== "diverged") ||
                (payload.decision !== "reconciled_absent" && payload.decision !== "reconciled_applied") ||
                typeof payload.reason !== "string" ||
                typeof payload.provenance !== "string") return []
            return [{
              id: row.id,
              operationId: payload.operationId,
              target: payload.target,
              previousStatus: payload.previousStatus,
              decision: payload.decision,
              reason: payload.reason,
              provenance: payload.provenance,
              createdAt: row.createdAt
            }]
          } catch {
            return []
          }
        })
    })
  }

  /**
   * Starts a task's execution requirements at the current causal revision. The first activation is idempotent, so a
   * task keeps its activation across replies. Only an explicit renewal records a new one, which makes earlier runs ineligible.
   */
  activateRequirement(request: TodoWriteRequest, itemId: string, requestId: string): Promise<RequirementActivation> {
    return this.recordActivation(request, itemId, requestId, "activation")
  }

  renewRequirement(request: TodoWriteRequest, itemId: string, requestId: string): Promise<RequirementActivation> {
    return this.recordActivation(request, itemId, requestId, "renewal")
  }

  private recordActivation(request: TodoWriteRequest, itemId: string, requestId: string, kind: RequirementActivation["kind"]): Promise<RequirementActivation> {
    assertWriter(request)
    validateRequestId(requestId)
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const prior = latestActivation(database, list.id, itemId)
      const replay = rows<{ id: string; item_id: string; kind: RequirementActivation["kind"]; list_revision: number; activated_at: number }>(database,
        "SELECT id, item_id, kind, list_revision, activated_at FROM todo_requirement_activations WHERE list_id = ? AND request_id = ?", [list.id, requestId])[0]
      if (replay) return { id: replay.id, itemId: replay.item_id, kind: replay.kind, listRevision: replay.list_revision, activatedAt: replay.activated_at }
      if (kind === "activation" && prior) return prior
      const item = rows<{ status: TodoStatus }>(database, "SELECT status FROM todo_items WHERE id = ? AND list_id = ?", [itemId, list.id])[0]
      if (!item) throw new Error("Requirement activation task was not found")
      if (item.status === "completed" || item.status === "cancelled") throw new Error("Requirement activation task is no longer actionable")
      const intentTask = rows<{ task_id: string }>(database, "SELECT task_id FROM todo_intent_tasks WHERE item_id = ? AND list_id = ? AND active = 1", [itemId, list.id])[0]
      if (!intentTask) throw new Error("Requirement activations are limited to active Intent tasks")
      const listRevision = bumpList(database, list.id, itemId, kind === "activation" ? "requirement_activated" : "requirement_renewed", "system", requestId, { kind })
      const activation: RequirementActivation = { id: randomUUID(), itemId, kind, listRevision, activatedAt: Date.now() }
      execute(database, "INSERT INTO todo_requirement_activations(id, list_id, item_id, request_id, kind, list_revision, activated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [activation.id, list.id, itemId, requestId, kind, listRevision, activation.activatedAt])
      return activation
    })
  }

  applyEvaluation(request: TodoWriteRequest, itemId: string, expectedVersion: number, evaluation: TodoEvaluation, requestId: string): Promise<TodoEvaluation> {
    assertWriter(request)
    validateRequestId(requestId)
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const prior = rows<{ evaluation_json: string }>(database, "SELECT evaluation_json FROM todo_evaluations WHERE list_id = ? AND request_id = ?", [list.id, requestId])[0]
      if (prior) return JSON.parse(prior.evaluation_json) as TodoEvaluation
      const row = rows<ItemRow & { task_id: string }>(database,
        "SELECT items.*, tasks.task_id FROM todo_items AS items JOIN todo_intent_tasks AS tasks ON tasks.item_id = items.id WHERE items.id = ? AND items.list_id = ? AND tasks.active = 1", [itemId, list.id])[0]
      if (!row) throw new Error(supersededItemMessage(database, list.id, itemId) ?? "Review task was not found in the active conversation")
      if (row.status !== "in_review") throw new TodoConflictError("Cannot review a TODO in " + row.status + " status")
      if (row.version !== expectedVersion) throw new TodoConflictError("TODO changed since review version " + expectedVersion + "; current version is " + row.version)
      const currentPlan = rows<{ plan_id: string; revision: number; goal: string }>(database, "SELECT plan_id, revision, goal FROM todo_intent_plans WHERE list_id = ?", [list.id])[0]
      if (!currentPlan || currentPlan.revision !== evaluation.metadata.planRevision) throw new TodoConflictError("Intent plan changed while its TODO was being evaluated")
      if (evaluation.schemaVersion !== 1) throw new Error("Evaluation schemaVersion must be 1")
      if (evaluation.taskId !== row.task_id) throw new Error("Evaluation task ID does not match the reviewed task")
      if (!["accept", "revise", "needs_evidence", "blocked"].includes(evaluation.decision)) throw new Error("Evaluation decision is not supported")
      const taskDefinition = rows<{ criteria_json: string | null }>(database, "SELECT criteria_json FROM todo_intent_tasks WHERE item_id = ? AND list_id = ? AND active = 1", [itemId, list.id])[0]
      const stored = requiredCriteria(taskDefinition.criteria_json)
      if (evaluation.criteria.length !== stored.length || evaluation.criteria.some((criterion, index) => criterion.criterionId !== stored[index].id)) {
        throw new Error("Evaluation criteria do not match the stored task criteria")
      }
      const observations = rows<{ id: string; item_id: string; tool_name: string; arguments_json: string; failed: number; exit_code: number | null; evidence_metadata: string | null }>(database,
        "SELECT observations.id, observations.item_id, observations.tool_name, observations.arguments_json, observations.failed, observations.exit_code, evidence.metadata_json AS evidence_metadata FROM todo_tool_observations AS observations LEFT JOIN todo_tool_evidence AS evidence ON evidence.observation_id = observations.id WHERE observations.list_id = ? AND observations.item_id IN (SELECT item_id FROM todo_intent_tasks WHERE list_id = ? AND active = 1)", [list.id, list.id])
      const evidenceIds = new Set(rows<{ id: string }>(database, "SELECT id FROM todo_evidence WHERE item_id = ?", [itemId]).map((entry) => entry.id))
      const observationIds = new Set(observations.map((observation) => observation.id))
      const acceptedObservationIds = new Set(acceptedFactsFor(database, list.project_id).map((fact) => fact.observationId))
      for (const [index, criterion] of evaluation.criteria.entries()) {
        if (!["passed", "failed", "unverified"].includes(criterion.status)) throw new Error(`Evaluation criteria[${index}].status is not supported`)
        for (const reference of criterion.evidenceRefs) {
          if (!observationIds.has(reference) && !evidenceIds.has(reference) && !acceptedObservationIds.has(reference)) {
            throw new Error(`Evaluation criteria[${index}].evidenceRefs references unknown evidence ID ${reference}`)
          }
        }
      }
      if (evaluation.decision === "accept") {
        const byId = new Map(observations.map((observation) => [observation.id, observation]))
        const unresolved = evaluation.criteria.flatMap((criterion) => {
          const reconciliation = criterion.reconciliation
          if (reconciliation?.reuse === "accepted") {
            // Reused criteria rest on current accepted facts in this project, not on this task's reads.
            return criterion.status === "passed" && criterion.evidenceRefs.length > 0 && criterion.evidenceRefs.every((id) => acceptedObservationIds.has(id))
              ? [] : [`${criterion.criterionId}: reused accepted fact is not cited`]
          }
          if (criterion.status !== "passed") return [`${criterion.criterionId}: not passed`]
          if (reconciliation?.outcome === "proven") return []
          // Semantic judgments stand only when they cite a trusted observation of this task or a shared one.
          if (reconciliation?.outcome === "semantic" && criterion.evidenceRefs.some((id) => byId.has(id))) return []
          return [`${criterion.criterionId}: ${reconciliation?.missing[0] ?? "no trusted observation establishes it"}`]
        })
        if (unresolved.length > 0) throw new Error(["Evaluation cannot accept unresolved criteria", ...unresolved].join("; "))
        const unfinishedDependency = rows<{ id: string }>(database,
          "SELECT prerequisite.id FROM todo_dependencies dependency JOIN todo_items prerequisite ON prerequisite.id = dependency.depends_on_item_id WHERE dependency.item_id = ? AND prerequisite.status != 'completed' LIMIT 1", [itemId])[0]
        if (unfinishedDependency) throw new Error("Cannot verify a task while its dependencies are incomplete")
      }
      const updatedAt = now()
      const status = evaluation.decision === "accept" ? "completed" : evaluation.decision === "revise" ? "in_progress" : evaluation.decision === "blocked" ? "blocked" : "in_review"
      const verification = evaluation.decision === "accept" ? "passed" : evaluation.decision === "revise" ? "failed" : "not_checked"
      const blockedReason = evaluation.decision === "blocked" ? evaluation.explanation : null
      const evaluationId = randomUUID()
      const observation = evaluation.observation && storableObservation(evaluation.observation, itemId, expectedVersion, currentPlan.revision)
      const recorded: TodoEvaluation = observation ? { ...evaluation, observation } : evaluation
      execute(database, "INSERT INTO todo_evaluations(id, list_id, item_id, request_id, task_version, decision, evaluation_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [evaluationId, list.id, itemId, requestId, expectedVersion, evaluation.decision, JSON.stringify(recorded), updatedAt])
      const updateResult = execute(database, "UPDATE todo_items SET status = ?, verification = ?, blocked_reason = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?",
        [status, verification, blockedReason, updatedAt, itemId, expectedVersion])
      if (updateResult.changes !== 1) throw new TodoConflictError("TODO changed while applying its evaluation")
      if (observation) recordAssessment(database, list.id, itemId, evaluationId, requestId, observation, expectedVersion + 1)
      if (evaluation.decision === "accept") recordAcceptedFacts(database, list.id, list.project_id, currentPlan, itemId, evaluation, new Map(observations.map((observation) => [observation.id, observation])), updatedAt, this.recordedIndex)
      bumpList(database, list.id, itemId, "evaluation_recorded", "system", requestId, { decision: evaluation.decision, evaluation: recorded })
      logTodoEvent("feedback.reconciled", { operation_id: list.id, item_id: itemId, decision: evaluation.decision, status, verification, request_id: requestId })
      if (status === "completed") logTodoEvent("todo.completed", { operation_id: list.id, item_id: itemId, verification, request_id: requestId })
      return recorded
    })
  }

  listAcceptedEvidence(request: TodoListRequest, options: { symbol?: string; path?: string } = {}): Promise<AcceptedFact[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      return acceptedFactsFor(database, project.id, { ...options, includeSuperseded: true })
    }).then(async (facts) => {
      await this.assess([], facts)
      return facts
    })
  }

  /**
   * Records successful, distinct uses of current accepted facts by one execution. A row is keyed by fact, kind and
   * execution, so repeating the same use inside an execution is ignored. Facts that are superseded or outside the
   * project are skipped. Freshness is checked by the caller, which reads source; this write only checks structure.
   */
  recordEvidenceUse(request: TodoListRequest, input: { kind: EvidenceUseKind; executionId: string; factIds: string[] }): Promise<number> {
    return this.sqlite.write((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return 0
      const current = new Set(acceptedFactsFor(database, project.id).map((fact) => fact.id))
      let recorded = 0
      for (const factId of new Set(input.factIds)) {
        if (!current.has(factId)) continue
        const { changes } = execute(database,
          "INSERT OR IGNORE INTO todo_evidence_usage (id, fact_id, project_id, conversation_id, execution_id, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [randomUUID(), factId, project.id, request.conversationId.trim(), input.executionId, input.kind, now()]
        )
        recorded += changes
      }
      return recorded
    })
  }

  /**
   * Every current accepted fact in the project with its lifetime lookup and reuse counts. Counts are per distinct
   * execution and kind, so the ranking is decided by independent use. Superseded facts are excluded from the candidates.
   */
  promotionCandidates(request: TodoListRequest): Promise<AcceptedFactUsage[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      const counts = new Map<string, { lookups: number; reuses: number }>()
      for (const row of rows<{ fact_id: string; kind: EvidenceUseKind; uses: number }>(database,
        "SELECT fact_id, kind, COUNT(*) AS uses FROM todo_evidence_usage WHERE project_id = ? GROUP BY fact_id, kind", [project.id])) {
        const entry = counts.get(row.fact_id) ?? { lookups: 0, reuses: 0 }
        if (row.kind === "lookup") entry.lookups = row.uses
        else entry.reuses = row.uses
        counts.set(row.fact_id, entry)
      }
      return acceptedFactsFor(database, project.id).map((fact) => ({ fact, lookups: 0, reuses: 0, ...counts.get(fact.id) }))
    })
  }

  listSymbolAliases(request: TodoListRequest): Promise<SymbolAlias[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      return symbolAliasesFor(database, project.id)
    })
  }

  /**
   * Records the user's reaction to one assessment. This is observational: it touches neither the TODO row nor the
   * list revision, so it cannot change status, verification, scheduling, or recovery.
   */
  setAssessmentReaction(request: TodoWriteRequest, assessmentId: string, reaction: TodoAssessmentReaction | null, requestId: string): Promise<TodoListSnapshot> {
    assertWriter(request)
    validateRequestId(requestId)
    return this.sqlite.write((database) => {
      const list = findList(database, request)
      if (!list) throw new Error("TODO list was not found in the active conversation")
      const assessment = rows<{ item_id: string; status: string }>(database, "SELECT item_id, status FROM todo_assessments WHERE id = ? AND list_id = ?", [assessmentId, list.id])[0]
      if (!assessment) throw new Error("Assessment was not found in the active conversation")
      if (assessment.status !== "assessed") throw new Error("Only assessed evaluations can receive a reaction")
      if (reaction !== null && !assessmentReactions.has(reaction)) throw new Error("Assessment reaction is not supported")
      const replayed = rows<{ id: string }>(database, "SELECT id FROM todo_assessment_reactions WHERE list_id = ? AND request_id = ?", [list.id, requestId]).length > 0
      const latest = rows<{ reaction: TodoAssessmentReaction | null }>(database, "SELECT reaction FROM todo_assessment_reactions WHERE assessment_id = ? ORDER BY seq DESC LIMIT 1", [assessmentId])[0]
      if (!replayed && (latest?.reaction ?? null) !== reaction) {
        execute(database, "INSERT INTO todo_assessment_reactions(id, list_id, assessment_id, reaction, actor, request_id, created_at) VALUES (?, ?, ?, ?, 'user', ?, ?)",
          [randomUUID(), list.id, assessmentId, reaction, requestId, now()])
        logger.info(`feedback.user_reaction task=${assessment.item_id} assessment=${assessmentId} reaction=${reaction ?? "cleared"} actor=user`)
      }
      return snapshotFor(database, list, request.includeCompleted, this.pendingObservations)
    })
  }

  markObservationPending(itemId: string, requestId: string): void {
    const requests = this.pendingObservations.get(itemId) ?? new Set<string>()
    requests.add(requestId)
    this.pendingObservations.set(itemId, requests)
  }

  clearObservationPending(itemId: string, requestId: string): void {
    const requests = this.pendingObservations.get(itemId)
    if (!requests) return
    requests.delete(requestId)
    if (requests.size === 0) this.pendingObservations.delete(itemId)
  }

  observationRecorded(request: TodoListRequest, itemId: string, requestId: string): Promise<boolean> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      return list !== undefined && rows<{ id: string }>(database,
        "SELECT id FROM todo_assessments WHERE list_id = ? AND item_id = ? AND evaluation_request_id = ? LIMIT 1", [list.id, itemId, requestId]).length > 0
    })
  }

  // Attaches an observation to the verdict it accompanies. Returns the stored observation, or undefined when this request was already recorded.
  recordObservation(request: TodoWriteRequest, itemId: string, requestId: string, observation: TodoObservation): Promise<TodoObservation | undefined> {
    assertWriter(request)
    validateRequestId(requestId)
    return this.sqlite.write((database) => {
      const list = findList(database, request)
      if (!list) throw new Error("TODO list was not found in the active conversation")
      const evaluation = rows<{ id: string; task_version: number; evaluation_json: string }>(database,
        "SELECT id, task_version, evaluation_json FROM todo_evaluations WHERE list_id = ? AND item_id = ? AND request_id = ?", [list.id, itemId, requestId])[0]
      if (!evaluation) throw new Error("Evaluation was not found for the observation")
      if (rows<{ id: string }>(database,
        "SELECT id FROM todo_assessments WHERE list_id = ? AND item_id = ? AND evaluation_request_id = ? LIMIT 1", [list.id, itemId, requestId]).length > 0) return undefined
      const { metadata } = JSON.parse(evaluation.evaluation_json) as TodoEvaluation
      const stored = storableObservation(observation, itemId, evaluation.task_version, metadata.planRevision)
      // A late observation for an older verdict is kept as history but must not displace the current assessment.
      const [latest] = rows<{ id: string }>(database, "SELECT id FROM todo_evaluations WHERE item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", [itemId])
      // A verdict bumps the TODO version exactly once, so its observation's result version is one above the reviewed version.
      recordAssessment(database, list.id, itemId, evaluation.id, requestId, stored, evaluation.task_version + 1, latest?.id === evaluation.id)
      return stored
    })
  }

  getAssessmentHistory(request: TodoListRequest, itemId: string): Promise<TodoAssessmentView[]> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      if (!list) return []
      return rows<AssessmentRow>(database, `${assessmentSelect} WHERE assessments.item_id = ? AND assessments.list_id = ? ORDER BY assessments.created_at, assessments.rowid`, [itemId, list.id])
        .map(assessmentViewOf)
    })
  }

  getEvaluationHistory(request: TodoListRequest, itemId: string): Promise<TodoEvaluation[]> {
    return this.sqlite.read((database) => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [request.projectFingerprint.trim()])[0]
      if (!project) return []
      const list = rows<ListRow>(database, "SELECT id, project_id, conversation_id, revision FROM todo_lists WHERE project_id = ? AND conversation_id = ?", [project.id, request.conversationId.trim()])[0]
      if (!list) return []
      const item = rows<{ id: string }>(database, "SELECT id FROM todo_items WHERE id = ? AND list_id = ?", [itemId, list.id])[0]
      if (!item) return []
      return rows<{ evaluation_json: string }>(database, "SELECT evaluation_json FROM todo_evaluations WHERE item_id = ? ORDER BY created_at", [itemId])
        .map((entry) => JSON.parse(entry.evaluation_json) as TodoEvaluation)
    })
  }

  getList(request: TodoListRequest): Promise<TodoListSnapshot> {
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      return snapshotFor(database, list, request.includeCompleted, this.pendingObservations)
    })
  }

  /**
   * Read-only view of a conversation's TODO list in the same project. It never creates a list
   * or writes a row, and the snapshot is a fresh copy. Undefined means no list exists yet.
   */
  readList(request: TodoListRequest): Promise<TodoListSnapshot | undefined> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      return list ? snapshotFor(database, list, request.includeCompleted, this.pendingObservations) : undefined
    })
  }

  getItem(request: TodoListRequest, itemId: string): Promise<{ item: TodoItem; evidence: TodoEvidence[] }> {
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const row = rows<ItemRow>(
        database,
        `SELECT items.id, items.list_id, items.parent_id, items.title, items.details, items.status, items.verification, items.priority,
                items.created_by, items.source, tasks.criteria_json, items.sort_order, items.blocked_reason, items.version, items.created_at, items.updated_at
         FROM todo_items AS items LEFT JOIN todo_intent_tasks AS tasks ON tasks.item_id = items.id
         WHERE items.id = ? AND items.list_id = ?`,
        [itemId, list.id]
      )[0]
      if (!row) throw new Error("TODO item was not found in the active conversation")
      const evidence = rows<TodoEvidence>(
        database,
        "SELECT id, item_id AS itemId, kind, summary, result, created_at AS createdAt FROM todo_evidence WHERE item_id = ? ORDER BY created_at",
        [itemId]
      )
      return { item: itemOf(row), evidence }
    })
  }

  createItem(request: TodoWriteRequest, input: CreateTodoInput, requestId: string, actor: "user" | "model" = "model"): Promise<TodoItem> {
    return this.createItemOutcome(request, input, requestId, actor).then((outcome) => outcome.item)
  }

  /**
   * Creates a TODO, or reuses the existing one when a model create matches a
   * task that is already present. Exact titles match first; within an
   * authoritative intent plan, a clear word overlap also matches. Ambiguous or
   * weak overlaps create a new item rather than merging distinct work.
   */
  createItemOutcome(request: TodoWriteRequest, input: CreateTodoInput, requestId: string, actor: "user" | "model" = "model"): Promise<TodoCreateOutcome> {
    assertWriter(request)
    validateRequestId(requestId)
    const title = input.title.trim()
    const parentId = input.parentId?.trim() || undefined
    if (!title || title.length > 500) throw new Error("TODO title must contain 1 to 500 characters")
    if (input.details && input.details.length > 8000) throw new Error("TODO details cannot exceed 8,000 characters")
    const priority = input.priority ?? "normal"
    if (!validPriorities.has(priority)) throw new Error("Invalid TODO priority")

    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const prior = parseRequest<TodoCreateOutcome | TodoItem>(database, list.id, requestId, "create")
      if (prior) return "item" in prior ? prior : { item: prior, reused: false }
      if (parentId) {
        const parent = rows<{ id: string }>(database, "SELECT id FROM todo_items WHERE id = ? AND list_id = ?", [parentId, list.id])[0]
        if (!parent) throw new Error("Parent TODO item must be in the active conversation")
      }
      if (actor === "model") {
        const wanted = normalizeTodoIdentity(title)
        const siblings = rows<ItemRow>(
          database,
          "SELECT * FROM todo_items WHERE list_id = ? AND status != 'cancelled' AND COALESCE(parent_id, '') = ? ORDER BY sort_order, created_at",
          [list.id, parentId ?? ""]
        )
        const exact = siblings.find((row) => normalizeTodoIdentity(row.title) === wanted)
        const planRows = exact ? [] : rows<ItemRow>(
          database,
          `SELECT items.* FROM todo_items AS items JOIN todo_intent_tasks AS tasks ON tasks.item_id = items.id
           WHERE items.list_id = ? AND tasks.list_id = ? AND tasks.active = 1 AND items.status != 'cancelled'`,
          [list.id, list.id]
        )
        const overlap = exact ? undefined : planOverlapMatch(planRows, title)
        const umbrella = exact || overlap ? undefined : planUmbrellaMatch(planRows, title)
        const reusedRow = exact ?? overlap ?? umbrella
        if (reusedRow) {
          const matchedBy = exact ? "title" : overlap ? "plan_overlap" : "plan_umbrella"
          const outcome: TodoCreateOutcome = { item: itemOf(reusedRow), reused: true, matchedBy }
          recordRequest(database, list.id, requestId, "create", outcome)
          logTodoEvent("todo.duplicate.reconciled", { operation_id: list.id, item_id: outcome.item.id, status: outcome.item.status, actor, matched_by: outcome.matchedBy ?? null, request_id: requestId })
          return outcome
        }
      }
      const id = insertItem(database, list.id, { parentId, title, details: input.details, priority, actor, requestId })
      const outcome: TodoCreateOutcome = { item: itemOf(rows<ItemRow>(database, "SELECT * FROM todo_items WHERE id = ?", [id])[0]), reused: false }
      recordRequest(database, list.id, requestId, "create", outcome)
      logTodoEvent("todo.created", { operation_id: list.id, item_id: id, status: outcome.item.status, actor, request_id: requestId })
      return outcome
    })
  }

  hasAuthoritativePlan(request: TodoListRequest): Promise<boolean> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      if (!list) return false
      return rows<{ plan_id: string }>(database, "SELECT plan_id FROM todo_intent_plans WHERE list_id = ?", [list.id]).length > 0
    })
  }

  /**
   * Whether one TODO is a task of this conversation's authoritative plan. A stale notice is written only for a fact
   * the active plan depends on, so this is the check the tool asks, never a guess from wording.
   */
  itemIsPlanTask(request: TodoListRequest, itemId: string): Promise<boolean> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      if (!list) return false
      if (rows<{ plan_id: string }>(database, "SELECT plan_id FROM todo_intent_plans WHERE list_id = ?", [list.id]).length === 0) return false
      return rows<{ task_id: string }>(database, "SELECT tasks.task_id FROM todo_intent_tasks AS tasks JOIN todo_items AS items ON items.id = tasks.item_id WHERE tasks.list_id = ? AND tasks.item_id = ? AND tasks.active = 1", [list.id, itemId]).length > 0
    })
  }

  /** Everything Feedback reviews a child proposal against. Throws when the parent cannot take a child. */
  childTodoContext(request: TodoListRequest, parentId: string): Promise<ChildTodoContext> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      const plan = list ? rows<{ plan_id: string; revision: number; goal: string }>(database, "SELECT plan_id, revision, goal FROM todo_intent_plans WHERE list_id = ?", [list.id])[0] : undefined
      if (!list || !plan) throw new Error("No authoritative plan exists for this conversation")
      const membership = planMembership(database, list.id)
      anchorForParent(membership, parentId)
      return childContext(membership, plan, parentId)
    })
  }

  /**
   * A result that needs no Feedback review: the recorded decision for this request or an identical
   * proposal. Undefined when Feedback must review.
   */
  childTodoReplay(request: TodoListRequest, proposal: ChildTodoProposal): Promise<ChildTodoOutcome | undefined> {
    validateRequestId(proposal.requestId)
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      if (!list) return undefined
      const byRequest = recordedChildOutcome(database, list.id, proposal)
      if (byRequest) return byRequest
      const fingerprint = childFingerprint(proposal)
      const decided = rows<{ result_json: string }>(
        database,
        "SELECT result_json FROM todo_child_proposals WHERE list_id = ? AND fingerprint = ? ORDER BY created_at DESC",
        [list.id, fingerprint]
      )
      for (const row of decided) {
        const outcome = liveChildOutcome(database, list.id, JSON.parse(row.result_json) as ChildTodoOutcome)
        if (outcome) return outcome
      }
      return undefined
    })
  }

  /**
   * A live TODO that already covers this title: an exact sibling under the parent, or an overlapping or
   * umbrella plan task. Read-only, so it decides without any model call or mutation.
   */
  existingTaskFor(request: TodoListRequest, title: string, parentId?: string): Promise<{ item: TodoItem; matchedBy: "title" | "plan_overlap" | "plan_umbrella"; planRevision: number } | undefined> {
    return this.sqlite.read((database) => {
      const list = findList(database, request)
      if (!list) return undefined
      const wanted = normalizeTodoIdentity(title)
      const siblings = rows<ItemRow>(
        database,
        "SELECT * FROM todo_items WHERE list_id = ? AND status != 'cancelled' AND COALESCE(parent_id, '') = ? ORDER BY sort_order, created_at",
        [list.id, parentId ?? ""]
      )
      const exact = siblings.find((row) => normalizeTodoIdentity(row.title) === wanted)
      const planRows = exact ? [] : rows<ItemRow>(
        database,
        `SELECT items.* FROM todo_items AS items JOIN todo_intent_tasks AS tasks ON tasks.item_id = items.id
         WHERE items.list_id = ? AND tasks.list_id = ? AND tasks.active = 1 AND items.status != 'cancelled'`,
        [list.id, list.id]
      )
      const overlap = exact ? undefined : planOverlapMatch(planRows, title)
      const umbrella = exact || overlap ? undefined : planUmbrellaMatch(planRows, title)
      const match = exact ? { row: exact, matchedBy: "title" as const } : overlap ? { row: overlap, matchedBy: "plan_overlap" as const } : umbrella ? { row: umbrella, matchedBy: "plan_umbrella" as const } : undefined
      if (!match) return undefined
      const [plan] = rows<{ revision: number }>(database, "SELECT revision FROM todo_intent_plans WHERE list_id = ?", [list.id])
      return { item: itemOf(match.row), matchedBy: match.matchedBy, planRevision: plan?.revision ?? 0 }
    })
  }


  /**
   * Applies a host-validated Feedback decision in one transaction. Accepted and
   * revised proposals insert exactly one child and advance the plan revision;
   * other decisions leave the TODO list untouched.
   */
  applyChildTodo(request: TodoWriteRequest, proposal: ChildTodoProposal, decision: ChildTodoDecision): Promise<ChildTodoOutcome> {
    assertWriter(request)
    validateRequestId(proposal.requestId)
    return this.sqlite.write((database) => {
      const list = findList(database, request)
      const plan = list ? rows<{ revision: number }>(database, "SELECT revision FROM todo_intent_plans WHERE list_id = ?", [list.id])[0] : undefined
      if (!list || !plan) throw new Error("No authoritative plan exists for this conversation")
      const recorded = recordedChildOutcome(database, list.id, proposal)
      if (recorded) return recorded
      const fingerprint = childFingerprint(proposal)
      const sameProposal = rows<{ result_json: string }>(
        database,
        "SELECT result_json FROM todo_child_proposals WHERE list_id = ? AND fingerprint = ? ORDER BY created_at DESC",
        [list.id, fingerprint]
      ).map((row) => liveChildOutcome(database, list.id, JSON.parse(row.result_json) as ChildTodoOutcome)).find((outcome) => outcome)
      if (sameProposal) return sameProposal

      const membership = planMembership(database, list.id)
      const parentId = decision.parentId ?? proposal.parentId
      anchorForParent(membership, proposal.parentId)
      if (parentId !== proposal.parentId) anchorForParent(membership, parentId)

      let kind: ChildTodoDecisionKind = decision.decision
      let itemId = decision.itemId
      let instruction = decision.instruction
      let planRevision = plan.revision

      if (kind === "accepted" || kind === "revised") {
        const title = (decision.title ?? proposal.title).trim()
        const details = (decision.details ?? proposal.details)?.trim() || undefined
        if (!title || title.length > 500) throw new Error("TODO title must contain 1 to 500 characters")
        if (details && details.length > 8000) throw new Error("TODO details cannot exceed 8,000 characters")
        const wanted = normalizeTodoIdentity(title)
        const sibling = rows<ItemRow>(
          database,
          "SELECT * FROM todo_items WHERE list_id = ? AND status != 'cancelled' AND COALESCE(parent_id, '') = ? ORDER BY sort_order, created_at",
          [list.id, parentId]
        ).find((row) => normalizeTodoIdentity(row.title) === wanted)
        if (sibling) {
          kind = "existing_task"
          itemId = sibling.id
          instruction = "An equivalent TODO already exists under this parent; use it instead of creating another."
        } else {
          itemId = insertItem(database, list.id, { parentId, title, details, priority: proposal.priority, actor: "model", requestId: proposal.requestId })
          planRevision = plan.revision + 1
          execute(database, "UPDATE todo_intent_plans SET revision = revision + 1, updated_at = ? WHERE list_id = ?", [now(), list.id])
        }
      } else if (kind === "existing_task") {
        if (!itemId || !membership.planTaskOf.has(itemId)) throw new Error("An existing-task decision must name an active item in the authoritative plan")
      } else {
        itemId = undefined
      }

      const outcome: ChildTodoOutcome = { decision: kind, parentId, itemId, planRevision, instruction }
      execute(database,
        "INSERT INTO todo_child_proposals(list_id, request_id, fingerprint, parent_id, decision, item_id, plan_revision, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [list.id, proposal.requestId, fingerprint, proposal.parentId, kind, itemId ?? null, planRevision, JSON.stringify(outcome), now()]
      )
      bumpList(database, list.id, itemId, "child_todo_decided", "model", proposal.requestId, { decision: kind, parentId, planRevision })
      logTodoEvent("todo.child.decided", { operation_id: list.id, item_id: itemId ?? null, decision: kind, plan_revision: planRevision, request_id: proposal.requestId })
      return outcome
    })
  }

  updateItem(request: TodoWriteRequest, input: UpdateTodoInput): Promise<TodoItem> {
    assertWriter(request)
    validateRequestId(input.requestId)
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const prior = parseRequest<TodoItem>(database, list.id, input.requestId, "update")
      if (prior) return prior
      const row = rows<ItemRow>(
        database,
        "SELECT * FROM todo_items WHERE id = ? AND list_id = ?",
        [input.itemId, list.id]
      )[0]
      if (!row) throw new Error("TODO item was not found in the active conversation")
      if (row.version !== input.expectedVersion) throw new TodoConflictError(`TODO changed since version ${input.expectedVersion}; current version is ${row.version}`)

      const patch = input.patch
      if (input.actor === "model" && row.created_by === "user" && (patch.title !== undefined || patch.details !== undefined || patch.priority !== undefined)) {
        throw new TodoConflictError("This TODO was authored by the user; propose edits instead of overwriting it")
      }
      if (!Object.keys(patch).length) throw new Error("TODO update must include at least one field")
      const title = patch.title === undefined ? row.title : patch.title.trim()
      if (!title || title.length > 500) throw new Error("TODO title must contain 1 to 500 characters")
      const details = patch.details === undefined ? row.details : patch.details
      if (details && details.length > 8000) throw new Error("TODO details cannot exceed 8,000 characters")
      const priority = patch.priority ?? row.priority
      const sortOrder = patch.sortOrder ?? row.sort_order
      if (!Number.isSafeInteger(sortOrder) || sortOrder < 0 || Math.abs(sortOrder - row.sort_order) > 1 || (sortOrder !== row.sort_order && input.actor !== "user")) {
        throw new Error("TODO reordering must move one position and be initiated by the user")
      }
      if (!validPriorities.has(priority)) throw new Error("Invalid TODO priority")

      let status = patch.status ?? row.status
      let blockedReason = patch.blockedReason === undefined ? row.blocked_reason : patch.blockedReason
      if (!validStatuses.has(status)) throw new Error("Invalid TODO status")
      if (status === "completed") {
        if (input.actor !== "user") {
          status = "in_review"
        }
        else if (row.status === "completed") throw new Error("Reopen a completed TODO before updating it")
        else throw new Error("Use explicit user completion to approve a TODO")
      }
      if (status === "blocked" && (!blockedReason?.trim() || isPlaceholderBlockReason(blockedReason))) {
        throw new Error("A blocked TODO requires a specific reason describing the external condition that prevents progress")
      }
      if (status !== "blocked") blockedReason = null
      const verification = row.status === "completed" ? "not_checked" : row.verification
      const allowed = statusTransitions[row.status]
      if (status !== row.status && !allowed.has(status)) throw new Error(`Invalid TODO transition: ${row.status} -> ${status}`)

      const updatedAt = now()
      const unchangedState = title === row.title
        && (details ?? null) === (row.details ?? null)
        && status === row.status
        && priority === row.priority
        && sortOrder === row.sort_order
        && (blockedReason ?? null) === (row.blocked_reason ?? null)
        && verification === row.verification
      if (unchangedState) {
        const unchanged = itemOf(row)
        recordRequest(database, list.id, input.requestId, "update", unchanged)
        logTodoEvent("todo.update.noop", { operation_id: list.id, item_id: row.id, status: row.status, version: row.version, actor: input.actor, request_id: input.requestId }, "debug")
        return unchanged
      }
      if (sortOrder !== row.sort_order) {
        const neighbor = rows<ItemRow>(database, "SELECT * FROM todo_items WHERE list_id = ? AND sort_order = ?", [list.id, sortOrder])[0]
        if (!neighbor) throw new Error("Cannot move TODO beyond the list boundary")
        execute(database, "UPDATE todo_items SET sort_order = ?, version = version + 1, updated_at = ? WHERE id = ?", [row.sort_order, updatedAt, neighbor.id])
      }
      execute(database,
        "UPDATE todo_items SET title = ?, details = ?, status = ?, verification = ?, priority = ?, sort_order = ?, blocked_reason = ?, version = version + 1, updated_at = ? WHERE id = ?",
        [title, details ?? null, status, verification, priority, sortOrder, blockedReason ?? null, updatedAt, row.id]
      )
      bumpList(database, list.id, row.id, "item_updated", input.actor, input.requestId, { ...patch, status, blockedReason })
      const item = itemOf(rows<ItemRow>(database, "SELECT * FROM todo_items WHERE id = ?", [row.id])[0])
      recordRequest(database, list.id, input.requestId, "update", item)
      logTodoEvent("todo.updated", { operation_id: list.id, item_id: row.id, status: item.status, version: item.version, actor: input.actor, request_id: input.requestId })
      return item
    })
  }

  /**
   * Records a model completion claim exactly once. The first valid claim moves
   * the TODO to in_review and queues its Feedback review. Repeats while that
   * review is pending are acknowledged without changing the version. Only
   * Feedback or a trusted user action can complete the TODO.
   */
  claimCompletion(request: TodoWriteRequest, input: { itemId: string; expectedVersion: number; requestId: string }): Promise<TodoCompletionClaim> {
    assertWriter(request)
    validateRequestId(input.requestId)
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const prior = parseRequest<TodoCompletionClaim>(database, list.id, input.requestId, "claim")
      if (prior) return prior
      const row = rows<ItemRow>(database, "SELECT * FROM todo_items WHERE id = ? AND list_id = ?", [input.itemId, list.id])[0]
      if (!row) throw new Error("TODO item was not found in the active conversation")
      if (row.status === "completed" || row.status === "cancelled") throw new Error(`Cannot claim completion for a ${row.status} TODO`)

      const review = reviewPathFor(database, list.id, row.id)
      const lastClaim = latestItemEvent(database, list.id, row.id, "completion_claimed")
      const lastEvaluation = latestItemEvent(database, list.id, row.id, "evaluation_recorded")
      const reviewPending = row.status === "in_review" && lastClaim !== undefined
        && (lastEvaluation === undefined || lastEvaluation.list_revision < lastClaim.list_revision)

      if (reviewPending) {
        const claimed = JSON.parse(lastClaim.payload_json) as { expectedVersion: number }
        if (input.expectedVersion < claimed.expectedVersion || input.expectedVersion > row.version) {
          throw new TodoConflictError(`Completion claim is already pending review at version ${row.version}; resubmitting from version ${input.expectedVersion} is not a valid retry`)
        }
        const claim: TodoCompletionClaim = { disposition: "already_submitted", item: itemOf(row), review }
        recordRequest(database, list.id, input.requestId, "claim", claim)
        logTodoEvent("todo.claim.already_submitted", { operation_id: list.id, item_id: row.id, version: row.version, request_id: input.requestId }, "debug")
        return claim
      }

      if (lastEvaluation) {
        const evaluated = JSON.parse(lastEvaluation.payload_json) as { decision: TodoEvaluationDecision; evaluation: TodoEvaluation }
        const newEvidence = rows<{ found: number }>(database,
          "SELECT 1 AS found FROM todo_events WHERE list_id = ? AND item_id = ? AND event_type IN ('tool_observed','evidence_added') AND list_revision > ? LIMIT 1",
          [list.id, row.id, lastEvaluation.list_revision]).length > 0
        if (evaluated.decision !== "accept" && !newEvidence) {
          const corrections = evaluated.evaluation.correctiveInstructions.length ? evaluated.evaluation.correctiveInstructions : [evaluated.evaluation.explanation]
          throw new TodoConflictError(`Feedback ${evaluated.decision === "needs_evidence" ? "needs more evidence" : "rejected the previous completion claim"} and no new observation was recorded. Do not resubmit the same claim; ${corrections.join("; ")}`)
        }
      }

      if (row.version !== input.expectedVersion) throw new TodoConflictError(`TODO changed since version ${input.expectedVersion}; current version is ${row.version}`)
      const alreadyInReview = row.status === "in_review"
      if (!alreadyInReview && !statusTransitions[row.status].has("in_review")) throw new Error(`Invalid TODO transition: ${row.status} -> in_review`)

      if (!alreadyInReview) {
        const claim = execute(database,
          "UPDATE todo_items SET status = 'in_review', verification = 'not_checked', blocked_reason = NULL, version = version + 1, updated_at = ? WHERE id = ? AND version = ?",
          [now(), row.id, row.version]
        )
        if (claim.changes !== 1) throw new TodoConflictError("TODO changed while recording its completion claim")
      }
      const resultVersion = alreadyInReview ? row.version : row.version + 1
      bumpList(database, list.id, row.id, "completion_claimed", "model", input.requestId, { expectedVersion: input.expectedVersion, resultVersion, previousStatus: row.status, review })
      const claim: TodoCompletionClaim = { disposition: "accepted", item: itemOf(rows<ItemRow>(database, "SELECT * FROM todo_items WHERE id = ?", [row.id])[0]), review }
      recordRequest(database, list.id, input.requestId, "claim", claim)
      logTodoEvent("todo.claim.accepted", { operation_id: list.id, item_id: row.id, previous_status: row.status, version: claim.item.version, review, request_id: input.requestId })
      return claim
    })
  }

  async completeByUser(request: TodoWriteRequest, itemId: string, expectedVersion: number, reason: string, requestId: string, approval: TrustedUserApproval): Promise<TodoItem> {
    assertWriter(request)
    validateRequestId(requestId)
    if (approval?.source !== "todo-panel") throw new Error("Only an explicit user action in the TODO panel can complete a TODO")
    const completionReason = reason.trim()
    if (!completionReason || completionReason.length > 1000) throw new Error("An explicit completion reason is required")
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const prior = parseRequest<TodoItem>(database, list.id, requestId, "complete")
      if (prior) return prior
      const row = rows<ItemRow>(database, "SELECT * FROM todo_items WHERE id = ? AND list_id = ?", [itemId, list.id])[0]
      if (!row) throw new Error("TODO item was not found in the active conversation")
      if (row.version !== expectedVersion) throw new TodoConflictError(`TODO changed since version ${expectedVersion}; current version is ${row.version}`)
      if (row.status === "completed" || row.status === "cancelled") throw new Error(`Cannot complete a ${row.status} TODO`)
      const unfinishedChild = rows<{ id: string }>(database, "SELECT id FROM todo_items WHERE parent_id = ? AND status NOT IN ('completed', 'cancelled') LIMIT 1", [itemId])[0]
      if (unfinishedChild) throw new Error("Complete or cancel child TODOs before completing their parent")
      const unfinishedDependency = rows<{ id: string }>(
        database,
        `SELECT dependency.item_id AS id FROM todo_dependencies dependency
         JOIN todo_items prerequisite ON prerequisite.id = dependency.depends_on_item_id
         WHERE dependency.item_id = ? AND prerequisite.status != 'completed' LIMIT 1`,
        [itemId]
      )[0]
      if (unfinishedDependency) throw new Error("Complete prerequisite TODOs before completing this task")
      const updatedAt = now()
      execute(database,
        "UPDATE todo_items SET status = 'completed', verification = 'waived', blocked_reason = NULL, version = version + 1, updated_at = ? WHERE id = ?",
        [updatedAt, itemId]
      )
      bumpList(database, list.id, itemId, "item_completed_by_user", "user", requestId, { reason: completionReason })
      const item = itemOf(rows<ItemRow>(database, "SELECT * FROM todo_items WHERE id = ?", [itemId])[0])
      recordRequest(database, list.id, requestId, "complete", item)
      logTodoEvent("todo.completed", { operation_id: list.id, item_id: itemId, verification: item.verification, actor: "user", request_id: requestId })
      return item
    })
  }

  addEvidence(request: TodoWriteRequest, input: AddTodoEvidenceInput): Promise<TodoEvidence> {
    assertWriter(request)
    validateRequestId(input.requestId)
    const kind = input.kind.trim()
    const summary = input.summary.trim()
    if (!kind || kind.length > 100) throw new Error("Evidence kind must contain 1 to 100 characters")
    if (!summary || summary.length > 2000) throw new Error("Evidence summary must contain 1 to 2,000 characters")
    if (!["observed", "passed", "failed"].includes(input.result)) throw new Error("Invalid evidence result")
    return this.sqlite.write((database) => {
      const list = ensureList(database, request)
      const prior = parseRequest<TodoEvidence>(database, list.id, input.requestId, "evidence")
      if (prior) return prior
      const item = rows<{ id: string }>(database, "SELECT id FROM todo_items WHERE id = ? AND list_id = ?", [input.itemId, list.id])[0]
      if (!item) throw new Error("TODO item was not found in the active conversation")
      const evidence: TodoEvidence = { id: randomUUID(), itemId: input.itemId, kind, summary, result: input.result, createdAt: now() }
      execute(database, "INSERT INTO todo_evidence(id, item_id, kind, summary, result, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        [evidence.id, evidence.itemId, evidence.kind, evidence.summary, evidence.result, evidence.createdAt]
      )
      bumpList(database, list.id, input.itemId, "evidence_added", "model", input.requestId, { kind, result: input.result, summary })
      recordRequest(database, list.id, input.requestId, "evidence", evidence)
      return evidence
    })
  }
  /**
   * Stage 6's durable store for the Git records, scoped to this conversation (§12). Each method is one write that
   * completes on its own, so no transaction spans a Git process or a network send (§11.1): the prepared record is
   * written before the process runs and the state is settled after it answers. A write is refused for another
   * conversation's row; a read answers for the project, because these rows are project knowledge like accepted facts.
   */
  gitStore(request: TodoWriteRequest): GitDurableBackend {
    const projectKey = request.projectFingerprint.trim()
    const conversationId = request.conversationId.trim()
    const projectOf = (database: Database): ProjectRow => {
      const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [projectKey])[0]
      if (!project) throw new Error("the project database holds no project for this fingerprint, so no Git record can be stored")
      return project
    }

    return {
      projectKey: () => projectKey,
      /** Answers with the row already stored for this session or conversation instead of overwriting it. */
      recordSession: async (input) => {
        assertWriter(request)
        if (!input.id.trim()) throw new Error("A Git session row needs the id the store gave")
        return this.sqlite.write((database) => {
          const project = projectOf(database)
          const stored = rows<GitSessionRow>(database, "SELECT * FROM git_sessions WHERE id = ?", [input.id])[0]
          // What the baseline read is kept as it was: a second call cannot replace it.
          if (stored) return gitSessionOf(stored)
          const prior = rows<GitSessionRow>(database, "SELECT * FROM git_sessions WHERE project_id = ? AND conversation_id = ? ORDER BY created_at, id", [project.id, conversationId])[0]
          if (prior) return gitSessionOf(prior)
          execute(database,
            "INSERT INTO git_sessions(id, project_id, conversation_id, task_id, host_key, repository_top, head_before, branch_before, real_index_digest, model_provider, model_name, restrictions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [input.id, project.id, conversationId, input.taskId ?? null, input.hostKey, input.repositoryTop, input.headBefore, input.branchBefore, input.realIndexDigest, input.model?.provider ?? null, input.model?.name ?? null, JSON.stringify(input.restrictions), now()])
          return gitSessionOf(rows<GitSessionRow>(database, "SELECT * FROM git_sessions WHERE id = ?", [input.id])[0]!)
        })
      },
      sessionFor: async (forConversation) => this.sqlite.read((database) => {
        const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [projectKey])[0]
        if (!project) return undefined
        const stored = rows<GitSessionRow>(database, "SELECT * FROM git_sessions WHERE project_id = ? AND conversation_id = ? ORDER BY created_at, id LIMIT 1", [project.id, forConversation.trim()])[0]
        return stored === undefined ? undefined : gitSessionOf(stored)
      }),
      /** A replayed call answers with the row it already has; nothing is recorded twice and nothing is overwritten. The key names the kind of operation it owns, so one call that commits and then publishes can hold both records. */
      recordOperation: async (input) => {
        assertWriter(request)
        if (!input.id.trim()) throw new Error("A Git operation row needs the id the store gave")
        return this.sqlite.write((database) => {
          const project = projectOf(database)
          const stored = rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE id = ?", [input.id])[0]
          if (stored) return gitOperationOf(stored)
          const byInvocation = rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE project_id = ? AND invocation_id = ?", [project.id, input.invocationId])[0]
          if (byInvocation) {
            /* The key names the kind of operation it owns, so one call that commits and then publishes can hold both records. A key holding another kind is not this operation's record, and nothing here answers a push with a commit row or the other way round. */
            if (byInvocation.kind !== input.kind) throw new Error(`the key ${input.invocationId} already holds a ${byInvocation.kind} record, so a ${input.kind} operation cannot be answered from it`)
            return gitOperationOf(byInvocation)
          }
          const createdAt = now()
          execute(database,
            "INSERT INTO git_operations(id, project_id, session_id, conversation_id, task_id, execution_id, host_key, invocation_id, kind, state, repository_top, request_json, result_json, observation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [input.id, project.id, input.sessionId, conversationId, input.taskId ?? null, input.executionId ?? null, input.hostKey, input.invocationId, input.kind, input.state, input.repositoryTop, JSON.stringify(input.request), JSON.stringify(input.result), input.observationId ?? null, createdAt, createdAt])
          return gitOperationOf(rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE id = ?", [input.id])[0]!)
        })
      },
      /** Compare-and-set: the row moves only while it still holds the state this call observed. */
      settleOperation: async (operationId, from, to, outcome, extra): Promise<GitSettlement> => {
        assertWriter(request)
        const stored = await this.sqlite.read((database) => {
          projectOf(database)
          const row = rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE id = ?", [operationId])[0]
          return row === undefined ? undefined : gitOperationOf(row)
        })
        if (!stored) return refusedSettlement("git_operation_not_found", `Settle refused: ${operationId} is not an operation this project recorded`, "Nothing was changed.")
        if (stored.conversationId !== undefined && stored.conversationId !== conversationId)
          return refusedSettlement("git_operation_other_conversation", `Settle refused: ${operationId} belongs to ${stored.conversationId}`, "A conversation may read a project operation; it cannot move another conversation's record.")
        if (stored.state !== from)
          return refusedSettlement("git_operation_state_changed", `Settle refused: ${operationId} no longer holds the state this call expected`, `It holds ${stored.state}, not ${from}. Nothing was changed; read the stored operation before anything else is claimed.`)
        const result = { ...stored.result, ...(extra === undefined ? {} : extra), ...(outcome === undefined ? {} : { outcome }) }
        const changed = await this.sqlite.write((database) => execute(database, "UPDATE git_operations SET state = ?, result_json = ?, updated_at = ? WHERE id = ? AND state = ?", [to, JSON.stringify(result), now(), operationId, from]).changes === 1)
        if (!changed) return refusedSettlement("git_operation_state_changed", `Settle refused: ${operationId} changed while this call was settling it`, "Nothing was overwritten; read the stored operation before anything else is claimed.")
        const settled = await this.sqlite.read((database) => gitOperationOf(rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE id = ?", [operationId])[0]!))
        return { ok: true, operation: settled, changed: true }
      },
      operation: async (operationId) => this.sqlite.read((database) => {
        const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [projectKey])[0]
        if (!project) return undefined
        const stored = rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE project_id = ? AND id = ?", [project.id, operationId])[0]
        return stored === undefined ? undefined : gitOperationOf(stored)
      }),
      /** The project's operations, newest first, bounded. Another conversation's row is readable but cannot be replayed from here. */
      listOperations: async (options) => this.sqlite.read((database) => {
        const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [projectKey])[0]
        if (!project) return []
        const limit = Math.min(options.limit ?? MAX_GIT_ROWS, MAX_GIT_ROWS)
        const conditions = ["project_id = ?"]
        const values: SqlValue[] = [project.id]
        if (options.sessionId) { conditions.push("session_id = ?"); values.push(options.sessionId) }
        if (options.conversationId) { conditions.push("conversation_id = ?"); values.push(options.conversationId.trim()) }
        if (options.kind) { conditions.push("kind = ?"); values.push(options.kind) }
        return rows<GitOperationRow>(database, `SELECT * FROM git_operations WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, id LIMIT ${limit}`, values).map(gitOperationOf)
      }),
      recordOwnership: async (input) => {
        assertWriter(request)
        if (!input.id.trim()) throw new Error("A Git ownership row needs the id the store gave")
        return this.sqlite.write((database) => {
          const stored = rows<GitOwnershipRow>(database, "SELECT * FROM git_change_ownership WHERE id = ?", [input.id])[0]
          if (stored) return gitOwnershipOf(stored)
          execute(database,
            "INSERT INTO git_change_ownership(id, session_id, operation_id, path, ownership, confidence, pre_digest, post_digest, hunk_json, source_observation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [input.id, input.sessionId, input.operationId ?? null, input.path, input.ownership, input.confidence, input.preDigest ?? null, input.postDigest ?? null, input.hunks === undefined ? null : JSON.stringify(input.hunks), input.sourceObservationId ?? null, now()])
          return gitOwnershipOf(rows<GitOwnershipRow>(database, "SELECT * FROM git_change_ownership WHERE id = ?", [input.id])[0]!)
        })
      },
      ownershipFor: async (sessionId, path) => this.sqlite.read((database) => {
        const conditions = ["session_id = ?"]
        const values: SqlValue[] = [sessionId]
        if (path !== undefined && path.trim() !== "") { conditions.push("path = ?"); values.push(path.trim()) }
        return rows<GitOwnershipRow>(database, `SELECT * FROM git_change_ownership WHERE ${conditions.join(" AND ")} ORDER BY created_at, id LIMIT ${MAX_GIT_ROWS}`, values).map(gitOwnershipOf)
      }),
      /** The observation the host recorded for this call, attached to the operation it produced. */
      linkObservation: async (operationId, observationId) => {
        assertWriter(request)
        return this.sqlite.write((database) => {
          const stored = rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE id = ?", [operationId])[0]
          if (!stored) return undefined
          execute(database, "UPDATE git_operations SET observation_id = ?, updated_at = ? WHERE id = ?", [observationId, now(), operationId])
          return gitOperationOf(rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE id = ?", [operationId])[0]!)
        })
      },
      operationEvidence: async (operationId) => {
        const found = await this.sqlite.read((database) => {
          const project = rows<ProjectRow>(database, "SELECT id, fingerprint FROM todo_projects WHERE fingerprint = ?", [projectKey])[0]
          if (!project) return undefined
          const stored = rows<GitOperationRow>(database, "SELECT * FROM git_operations WHERE project_id = ? AND id = ?", [project.id, operationId])[0]
          if (!stored) return undefined
          const record = optionalString(stored.observation_id) === undefined ? undefined : retainedEvidenceFor(database, "", false, { projectId: project.id, limit: MAX_GIT_ROWS })
          return { operation: gitOperationOf(stored), record: record === undefined ? undefined : record.find((entry) => entry.observationId === stored.observation_id) }
        })
        if (!found) return undefined
        if (found.record !== undefined) await this.assess([found.record], [])
        return { operation: found.operation, ...(found.record === undefined ? {} : { evidence: found.record }) }
      }
    }
  }

}

/** The production project key: one project per database, so folder order never splits project evidence. */
export const PROJECT_FINGERPRINT = "project"
export const workspaceProjectFingerprint = (workspaceUris: string[]): string => {
  if (!workspaceUris.length) return "unscoped"
  const normalized = workspaceUris.map((uri) => uri.trim()).filter(Boolean).sort()
  if (!normalized.length) return "unscoped"
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex")
}

export { TodoConflictError } from "./types"
