import { logger } from "../../common/logger"
import { assessAcceptedFacts, type CurrentSource, evidenceLookupArguments, factNamedBy, projectCandidateEntries, resolveAcceptedFacts } from "../todos/deterministic-verifier"
import { TodoRepository } from "../todos/repository"
import { aggregateValidity } from "../todos/source-validity"
import { AcceptedFact, QUERY_EVIDENCE_TOOL_NAME, TodoActor, TodoPriority, TodoStatus, TodoWriteRequest } from "../todos/types"

import { argumentFailure, argumentReader, textArgument, ToolArgumentError, type ToolArguments } from "./arguments"
import { toolInstructionCatalog } from "./tool-instructions"
import { Tool, ToolResult } from "./workspace"

export interface TodoToolOptions {
  /** Whether the user's own message directly asked for TODO creation. Read from trusted conversation state. */
  isUserAuthorized?: () => boolean
  /** The boundary the repository owns, or a host override of the current text. A consumer that supplies neither still gets validity decided by the repository. */
  readCurrentSource?: CurrentSource
  executionId?: string
  /** The tools registered for this reply. A hint may name a tool only when it is on this list. */
  registeredTools?: () => readonly string[]
}

/**
 * Counts a successful, current use of accepted facts for the project ranking. Usage is best-effort: a failed write is logged
 * and never fails the tool call that used the evidence.
 */
const recordEvidenceUse = (
  repository: TodoRepository,
  scope: TodoWriteRequest,
  options: TodoToolOptions,
  kind: "lookup" | "reuse",
  factIds: string[]
): Promise<void> => 
{
  if (!options.executionId || !factIds.length) return Promise.resolve()
  return repository.recordEvidenceUse(scope, { kind, executionId: options.executionId, factIds })
    .then(() => undefined, (error: unknown) => 
{
      logger.warn(`[Evidence] could not record ${kind} use: ${error instanceof Error ? error.message : String(error)}`)
    })
}

const result = (value: unknown, summary: string): ToolResult => ({
  output: JSON.stringify(value),
  summary
})

const errorResult = (error: unknown): ToolResult => ({
  output: `Native TODO tool error: ${error instanceof Error ? error.message : String(error)}`,
  summary: "native TODO tool failed",
  failed: true
})

const priorities = new Set<TodoPriority>(["low", "normal", "high", "urgent"])
const statuses = new Set<TodoStatus>(["pending", "in_progress", "blocked", "completed", "cancelled"])
const EVIDENCE_LOOKUP_LIMIT = 20
/** A candidate is a proposal, never a verdict: the model confirms one by reading it, and the fact keeps its recorded path. */
const MOVED_FILE_HINT = "if the file moved, read a candidate to confirm; this fact keeps its original path as history"

const requestId = (args: ToolArguments) => 
{
  const value = textArgument("native TODO tool", "request_id", args)?.trim()
  if (!value) throw new Error("request_id is required; generate a non-empty unique ID and reuse it only when retrying this exact mutation")
  return value
}

const evidenceResult = (value: string): "observed" | "passed" | "failed" => 
{
  switch (value.trim().toLowerCase()) 
{
    case "observed":
      return "observed"
    case "passed":
    case "success":
    case "successful":
    case "pass":
    case "ok":
      return "passed"
    case "failed":
    case "failure":
    case "failing":
    case "fail":
      return "failed"
    default:
      throw new Error("Evidence result must be observed, passed, or failed (success/successful/pass and failure/failing/fail are also accepted)")
  }
}

export const todoTools = (
  repository: TodoRepository,
  scope: TodoWriteRequest,
  onChanged: () => void,
  options: TodoToolOptions = {}
): Tool[] => [
  {
  ...toolInstructionCatalog.lookupRequired("twinny_todo_list"),




    readOnly: true,
    async run(args) 
{
      try 
{
        const a = argumentReader("twinny_todo_list", args)
        const includeCompleted = a.flag("include_completed")
        const other = a.text("conversation_id")?.trim()
        if (other && other !== scope.conversationId) 
{
          const snapshot = await repository.readList({ ...scope, conversationId: other, includeCompleted })
          if (!snapshot) throw new Error("No TODO list exists for that conversation in this project")
          return result({ ...snapshot, read_only: true }, "read another conversation's TODO list read-only")
        }
        return result(await repository.getList({ ...scope, includeCompleted }), "read the native TODO list")
      }
 catch (error) 
{
        return errorResult(error)
      }
    }
  },
  {
  ...toolInstructionCatalog.lookupRequired("twinny_todo_get"),



    readOnly: true,
    async run(args) 
{
      try 
{
        const a = argumentReader("twinny_todo_get", args)
        const itemId = a.text("item_id")
        if (!itemId) throw new Error("item_id is required")
        return result(await repository.getItem(scope, itemId), "read a native TODO")
      }
 catch (error) 
{
        return errorResult(error)
      }
    }
  },
  {
  ...toolInstructionCatalog.lookupRequired("twinny_evidence_lookup"),
    readOnly: true,
    async run(args) 
{
      try 
{
        const a = argumentReader("twinny_evidence_lookup", args)
        const symbol = a.text("symbol")?.trim() || undefined
        const path = a.text("path")?.trim() || undefined
        if (!symbol && !path) throw new ToolArgumentError(
          argumentFailure("missing_argument", "twinny_evidence_lookup requires at least one of symbol or path.", {
            required_argument: "symbol or path",
            recovery: "Send symbol for an exact source symbol, path for an exact workspace-relative file, or both."
          })
        )
        const facts = (await repository.listAcceptedEvidence(scope, { symbol, path })).slice(0, EVIDENCE_LOOKUP_LIMIT)
        const statuses = await assessAcceptedFacts(facts, options.readCurrentSource)
        const resolution = resolveAcceptedFacts(statuses)
        logger.debug(`[Evidence] lookup project=${scope.projectFingerprint.slice(0, 12)} symbol=${symbol ?? "-"} path=${path ?? "-"} matches=${statuses.length} resolution=${resolution}`)
        if (!statuses.length) logger.trace("[Evidence] lookup found no accepted fact for this project; facts are recorded only after a deterministic proof, so a missing fact means none was proven yet")
        await recordEvidenceUse(repository, scope, options, "lookup", statuses.filter((status) => status.freshness === "current").map((status) => status.fact.id))
        // Facts and recorded observations are counted apart, and the lookup itself writes only its own event.
        const access = await repository.evidenceAccess(scope)
        const registered = options.registeredTools?.() ?? []
        const summary = path === undefined ? undefined : await access.lookupSummary(path, statuses.length, registered)
        const retrievableItem = (observationId?: string) => 
{
          if (observationId === undefined || summary === undefined) return undefined
          const item = summary.items.find((entry) => entry.observationId === observationId)
          return item !== undefined && item.retrievable ? item : undefined
        }
        const found = await Promise.all(statuses.map(async (status) => 
{
          const { fact, freshness, reason, validity, reference } = status
          const candidates = validity === "invalid" || validity === "stale" ? await repository.findRelocationCandidates({ path: fact.path, contentHash: fact.sourceHash }) : []
          return {
            evidence_id: fact.id,
            symbol: fact.symbol,
            tool_name: fact.toolName,
            ...(fact.registeredTool ? { registered_tool: fact.registeredTool } : {}),
            path: fact.path,
            start_line: fact.startLine,
            end_line: fact.endLine,
            source_hash: fact.sourceHash,
            observation_id: fact.observationId,
            conversation_id: fact.conversationId,
            item_id: fact.itemId,
            plan_revision: fact.planRevision,
            accepted_at: fact.acceptedAt,
            freshness,
            validity, reference,
            ...(candidates.length ? { relocation_candidates: candidates } : {}),
            ...(reason ? { reason } : {}),
            ...(freshness !== "current" && !fact.supersededBy
              ? { refresh: retrievableItem(fact.observationId) !== undefined && registered.includes(QUERY_EVIDENCE_TOOL_NAME)
                ? `read through ${QUERY_EVIDENCE_TOOL_NAME} observation ${fact.observationId} lines ${fact.startLine}-${fact.endLine}, which the store still holds`
                : `read ${fact.path} lines ${fact.startLine}-${fact.endLine} again${candidates.length ? `; ${MOVED_FILE_HINT}` : ""}` }
              : {}),
            ...(status.notice === undefined || !(await planDependsOnFact(repository, scope, fact)) ? {} : { notice: status.notice })
          }
        }))
        const referenceValidity = aggregateValidity(statuses.map((status) => status.reference))
        return {
          ...result({
            ok: true,
            resolution,
            ...(referenceValidity === undefined ? {} : { referenceValidity }),
            accepted_facts: { count: statuses.length, items: found },
            ...(summary === undefined ? {} : {
              recorded_observations: { count: summary.observations, items: summary.items },
              ...(summary.statement === undefined ? {} : { statement: summary.statement }),
              ...(summary.currentResolution === undefined ? {} : { current_resolution: summary.currentResolution }),
              ...(summary.nextAction === undefined ? {} : { next_action: summary.nextAction }),
              ...(summary.retrievableThrough === undefined ? {} : { retrievable_through: summary.retrievableThrough })
            }),
            total: statuses.length,
            limit: EVIDENCE_LOOKUP_LIMIT
          }, `accepted facts ${statuses.length}, recorded observations ${summary?.observations ?? 0}, resolution ${resolution}`),
          observation: { arguments: evidenceLookupArguments({ symbol, path, resolution, factCount: found.length }) }
        }
      }
 catch (error) 
{
        return errorResult(error)
      }
    }
  },
  {
  ...toolInstructionCatalog.lookupRequired("twinny_todo_create"),




    async run(args) 
{
      try 
{
        const a = argumentReader("twinny_todo_create", args)
        const title = a.text("title")
        if (!title) throw new Error("title is required")
        const details = a.text("details")
        const priority = a.text("priority") as TodoPriority | undefined
        if (priority && !priorities.has(priority)) throw new Error("Invalid priority")
        const key = requestId(args)
        const parentId = a.text("todo_parent_id")?.trim() || undefined
        if (!(await repository.hasAuthoritativePlan(scope)) || options.isUserAuthorized?.()) 
{
          const outcome = await repository.createItemOutcome(scope, {
            title,
            details,
            parentId,
            priority
          }, key)
          onChanged()
          const { item } = outcome
          return result({
            ok: true,
            result: outcome.reused ? "existing_task" : "created",
            item_id: item.id,
            task_status: item.status,
            version: item.version,
            title: item.title,
            ...(outcome.reused ? { matched_by: outcome.matchedBy } : {}),
            next_action: outcome.reused ? "use_existing_task" : "continue",
            item
          }, outcome.reused ? "matched an existing native TODO" : "created a native TODO")
        }
        if (!parentId) throw new Error("todo_parent_id is required: add work beneath an existing plan TODO")
        const outcome = await repository.createItemOutcome(scope, {
          title,
          details,
          parentId,
          priority
        }, key)
        onChanged()
        return result({
          ok: true,
          result: outcome.reused ? "existing_task" : "created",
          item_id: outcome.item.id,
          task_status: outcome.item.status,
          version: outcome.item.version,
          next_action: outcome.reused ? "use_existing_task" : "continue"
        }, outcome.reused ? "matched an existing native TODO" : "created a native TODO")
      }
 catch (error) 
{
        return errorResult(error)
      }
    }
  },
  {
  ...toolInstructionCatalog.lookupRequired("twinny_todo_update"),




    async run(args) 
{
      try 
{
        const a = argumentReader("twinny_todo_update", args)
        const itemId = a.text("item_id")
        if (!itemId) throw new Error("item_id is required")
        const expectedVersion = a.number("expected_version")
        if (expectedVersion === undefined || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new Error("expected_version must be a positive integer")
        const status = a.text("status") as TodoStatus | undefined
        const priority = a.text("priority") as TodoPriority | undefined
        if (status && !statuses.has(status)) throw new Error("Invalid status")
        if (priority && !priorities.has(priority)) throw new Error("Invalid priority")
        const patch: Record<string, string> = {}
        for (const [source, target] of [["title", "title"], ["details", "details"], ["status", "status"], ["priority", "priority"], ["blocked_reason", "blockedReason"]]) 
{
          const value = a.text(source)
          if (value !== undefined) patch[target] = value
        }
        if (status === "completed") 
{
          const others = Object.keys(patch).filter((key) => key !== "status")
          if (others.length) throw new Error(`A completion update must not change other fields (${others.join(", ")}); update those separately`)
          const claim = await repository.claimCompletion(scope, {
            itemId,
            expectedVersion,
            requestId: requestId(args)
          })
          onChanged()
          return result({
            ok: true,
            claim: "accepted",
            item_id: claim.item.id,
            task_status: claim.item.status,
            version: claim.item.version,
            retry_required: false,
            next_action: "continue"
          }, "completed a native TODO")
        }
        const item = await repository.updateItem(scope, {
          itemId,
          expectedVersion,
          patch,
          actor: "model" as TodoActor,
          requestId: requestId(args)
        })
        onChanged()
        return result(item, "updated a native TODO")
      }
 catch (error) 
{
        return errorResult(error)
      }
    }
  },
  {
  ...toolInstructionCatalog.lookupRequired("twinny_todo_evidence"),




    async run(args) 
{
      try 
{
        const a = argumentReader("twinny_todo_evidence", args)
        const itemId = a.text("item_id")
        if (!itemId) throw new Error("item_id is required")
        const factId = a.text("accepted_fact_id")?.trim()
        if (factId) 
{
          const reference = await acceptedFactReference(repository, scope, options, itemId, factId, requestId(args))
          onChanged()
          return result(reference, "recorded a host-verified accepted fact as native TODO evidence")
        }
        const kind = a.text("kind")
        const summary = a.text("summary")
        const value = a.text("result")
        if (!kind || !summary || !value) throw new Error("item_id, kind, summary and result are required")
        const evidence = await repository.addEvidence(scope, {
          itemId,
          kind,
          summary,
          result: evidenceResult(value),
          requestId: requestId(args)
        })
        onChanged()
        return result(evidence, "recorded native TODO evidence")
      }
 catch (error) 
{
        return errorResult(error)
      }
    }
  }
]

/**
 * §6's wire rule: a stale notice is written only when the active plan depends on the fact it names. A fact no
 * active plan task relies on gets no notice, so notices are never inserted indiscriminately.
 */
const planDependsOnFact = async (repository: TodoRepository, scope: TodoWriteRequest, fact: AcceptedFact): Promise<boolean> => 
{
  if (fact.itemId === undefined) return false
  if (!(await repository.itemIsPlanTask(scope, fact.itemId))) return false
  const { item } = await repository.getItem(scope, fact.itemId)
  return item.status !== "completed" && item.status !== "cancelled"
}

/**
 * Validates a model's reference to an accepted fact on the host, then records it as this TODO's evidence. The fact must
 * belong to this project, not be superseded, be current in the workspace, and be named by one of the TODO's criteria.
 * It attaches provenance only: TODO status is decided by the implementing agent through twinny_todo_update.
 */
const acceptedFactReference = async (
  repository: TodoRepository,
  scope: TodoWriteRequest,
  options: TodoToolOptions,
  itemId: string,
  factId: string,
  requestId: string
) => 
{
  const fact = (await repository.listAcceptedEvidence(scope)).find((candidate) => candidate.id === factId)
  if (!fact) throw new Error("accepted fact was not found in this project")
  if (fact.supersededBy) throw new Error(`accepted fact ${factId} was superseded by ${fact.supersededBy}; cite the replacement instead`)
  const [status] = await assessAcceptedFacts([fact], options.readCurrentSource)
  if (status.freshness !== "current") 
{
    throw new Error(`accepted fact ${factId} is ${status.freshness}${status.reason ? `: ${status.reason}` : ""}; read ${fact.path} lines ${fact.startLine}-${fact.endLine} again`)
  }
  const { item } = await repository.getItem(scope, itemId)
  const named = (item.criteria ?? []).some(({ verification }) => 
{
    if (verification.kind === "accepted_fact_exists") return factNamedBy(verification.identity, verification.symbol, fact) && (verification.path === undefined || verification.path === fact.path)
    if (verification.kind === "source_location" || verification.kind === "source_range" || verification.kind === "source_fingerprint") 
{
      return factNamedBy(verification.identity, verification.symbol, fact) && (verification.path === undefined || verification.path === fact.path)
    }
    return false
  })
  if (!named) 
{
    throw new Error(`accepted fact ${factId} is not the subject of a typed criterion of this TODO`)
  }
  const evidence = await repository.addEvidence(scope, {
    itemId,
    kind: "accepted_fact",
    summary: `Host-verified accepted fact ${fact.id}: ${fact.symbol} in ${fact.path} lines ${fact.startLine}-${fact.endLine}, fingerprint ${fact.sourceHash}, observation ${fact.observationId}, ${fact.conversationId ? `from conversation ${fact.conversationId}` : "with no originating conversation recorded"}, accepted ${fact.acceptedAt}.`,
    result: "observed",
    requestId
  })
  await recordEvidenceUse(repository, scope, options, "reuse", [fact.id])
  return evidence
}

export const todoWorkspaceTools = (
  repository: TodoRepository,
  scope: TodoWriteRequest,
  onChanged: () => void,
  options: TodoToolOptions = {}
): import("./workspace").WorkspaceTools => 
{
  const tools = todoTools(repository, scope, onChanged, options)
  return {
    tools,
    orientation: "Moriarty's canonical TODO list for the current conversation is available through native TODO tools, including ordinary chats with Agent mode off. These tools write only to the current conversation's list. Another conversation's list is read-only through twinny_todo_list. Create tasks as top-level items or beneath an existing plan TODO. Mark status completed immediately when the implementing agent considers the task done, reopen with pending or in_progress if needed, and proceed to dependent tasks. Report every native TODO tool error; a retry does not erase an earlier failure.",
    instructionFiles: () => [],
    async run(call, context) 
{
      const tool = tools.find((candidate) => candidate.name === call.name)
      if (!tool) return { output: `Unknown native TODO tool: ${call.name}`, summary: "rejected an unknown TODO tool", failed: true }
      return tool.run(call.args, context)
    }
  }
}
