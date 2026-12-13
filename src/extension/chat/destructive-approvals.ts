import fs from "fs"
import path from "path"

import { diagnosticEvent } from "../diagnostics"

export type DestructiveOperation = "remove" | "move" | "rename" | "delete-recreate"

export interface DestructiveApproval {
  operation: DestructiveOperation
  resource: string
  lifetime: "session" | "project"
  projectHome?: string
}

export interface DestructiveApprovalMemento {
  get<T>(key: string): T | undefined
  update(key: string, value: unknown): PromiseLike<void>
}

export const DESTRUCTIVE_PROJECT_APPROVALS_KEY = "moriarty.destructiveProjectApprovals"
export const SESSION_FILE_DELETIONS_KEY = "moriarty.sessionSuccessfulFileDeletions"

interface SuccessfulFileDeletion {
  projectHome: string
  resource: string
  timestamp: string
  sessionId: string
  count: number
}

export interface DeletionAuthorizationDecision {
  requestedTarget: string
  normalizedIdentity: string
  sessionId: string
  firstDeletionAutoAllow: boolean
  previousAutomaticDeletionCount: number
  previousAutomaticDeletionTimestamp?: string
  applicableGrant?: DestructiveApproval
  gitRecoverabilityStatus: "recoverable" | "unrecoverable" | "not-checked"
  authorized: boolean
  automaticDeletion: boolean
  exactReason: string
  approvalReason?: string
}

export interface DeletionAuthorizationContext {
  gitRecoverable: boolean
  gitStatus: "recoverable" | "unrecoverable" | "not-checked"
  independentReason?: string
}

const canonical = (resource: string): string => 
{
  const absolute = path.resolve(resource)
  try 
{
    return fs.realpathSync.native(absolute)
  }
 catch 
{
    const parent = path.dirname(absolute)
    try 
{
      return path.join(fs.realpathSync.native(parent), path.basename(absolute))
    }
 catch 
{
      return absolute
    }
  }
}

export class DestructiveApprovalStore 
{
  private readonly session = new Map<string, DestructiveApproval>()
  private project: DestructiveApproval[]
  private deletions: SuccessfulFileDeletion[]
  private currentSessionId: string
  private sessionDeletions = new Map<string, SuccessfulFileDeletion[]>()

  constructor(
    private readonly memento: DestructiveApprovalMemento | undefined,
    private readonly projectHome: () => string,
    private readonly firstDeletionAutoAllow: () => boolean = () => true,
    private readonly sessionId: () => string = () => "extension-session"
  ) 
{
    this.currentSessionId = sessionId()
    const saved = memento?.get<unknown>(DESTRUCTIVE_PROJECT_APPROVALS_KEY)
    this.project = Array.isArray(saved)
      ? saved.filter((value): value is DestructiveApproval => 
{
          if (!value || typeof value !== "object") return false
          const item = value as Partial<DestructiveApproval>
          return (item.operation === "remove" || item.operation === "move" || item.operation === "rename" || item.operation === "delete-recreate")
            && typeof item.resource === "string"
            && typeof item.projectHome === "string"
        }).map((item) => ({ ...item, lifetime: "project" as const }))
      : []
    const savedDeletions = memento?.get<unknown>(SESSION_FILE_DELETIONS_KEY)
    const stored = Array.isArray(savedDeletions)
      ? savedDeletions.filter((value): value is SuccessfulFileDeletion => 
{
          if (!value || typeof value !== "object") return false
          const item = value as Partial<SuccessfulFileDeletion>
          return typeof item.projectHome === "string"
            && typeof item.resource === "string"
            && typeof item.timestamp === "string"
            && typeof item.sessionId === "string"
            && typeof item.count === "number"
        })
      : []
    for (const item of stored) 
{
      const items = this.sessionDeletions.get(item.sessionId) ?? []
      this.sessionDeletions.set(item.sessionId, [...items, item])
    }
    this.deletions = this.sessionDeletions.get(this.currentSessionId) ?? []
  }

  private ensureSession(): void 
{
    const next = this.sessionId()
    if (next === this.currentSessionId) return
    this.currentSessionId = next
    this.session.clear()
    this.deletions = this.sessionDeletions.get(next) ?? []
  }

  private projectRelative(resource: string): string | undefined 
{
    const home = this.projectHome()
    if (!home) return undefined
    const absolute = canonical(resource)
    const canonicalHome = canonical(home)
    const relative = path.relative(canonicalHome, absolute)
    if (!relative || relative === "" || relative.startsWith(".."+path.sep) || relative === ".." || path.isAbsolute(relative)) return undefined
    return relative.split(path.sep).join("/")
  }

  private deletionKey(resource: string): string | undefined 
{
    const relative = this.projectRelative(resource)
    if (!relative) return undefined
    return JSON.stringify([this.projectHome(), relative])
  }

  private normalizedIdentity(resource: string): string 
{
    const relative = this.projectRelative(resource)
    return relative ?? canonical(resource)
  }

  private previousDeletion(resource: string): SuccessfulFileDeletion | undefined 
{
    this.ensureSession()
    const deletionKey = this.deletionKey(resource)
    return deletionKey === undefined
      ? undefined
      : this.deletions.find((item) => JSON.stringify([item.projectHome, item.resource]) === deletionKey)
  }

  authorizeDeletion(resource: string, context: DeletionAuthorizationContext): DeletionAuthorizationDecision 
{
    this.ensureSession()
    const key = this.key("remove", resource)
    const previous = this.previousDeletion(resource)
    const count = previous?.count ?? 0
    const grant = this.session.get(key) ?? this.project.find((item) =>
      item.projectHome === this.projectHome() && this.key(item.operation, item.resource) === key
    )
    const setting = this.firstDeletionAutoAllow()
    let authorized = false
    let automaticDeletion = false
    let exactReason = ""
    let approvalReason: string | undefined
    const relative = this.projectRelative(resource) ?? this.normalizedIdentity(resource)

    if (context.independentReason) 
{
      exactReason = previous
        ? `independent reason: ${context.independentReason}; also previously auto-deleted in this session`
        : context.independentReason
      approvalReason = previous
        ? `${path.basename(relative)} has already been deleted once automatically. Approval is required for subsequent deletion operations in this session.\n(git has no copy of it as it is now)`
        : context.independentReason
    }
 else if (grant) 
{
      authorized = true
      exactReason = grant.lifetime === "project" ? "previously granted project authorization" : "previously granted session authorization"
    }
 else if (setting && !previous && this.projectRelative(resource) !== undefined) 
{
      authorized = true
      automaticDeletion = true
      exactReason = "first deletion auto-allow for this file in the current session"
    }
 else if (previous) 
{
      exactReason = "previous successful automatic deletion of this file in the current session"
      approvalReason = `${path.basename(relative)} has already been deleted once automatically. Approval is required for subsequent deletion operations in this session.`
    }
 else 
{
      exactReason = "first deletion auto-allow is disabled"
      approvalReason = "Deletion approval is required because the first-deletion automatic authorization setting is disabled."
    }

    const decision: DeletionAuthorizationDecision = {
      requestedTarget: resource,
      normalizedIdentity: this.normalizedIdentity(resource),
      sessionId: this.currentSessionId,
      firstDeletionAutoAllow: setting,
      previousAutomaticDeletionCount: count,
      previousAutomaticDeletionTimestamp: previous?.timestamp,
      applicableGrant: grant,
      gitRecoverabilityStatus: context.gitStatus,
      authorized,
      automaticDeletion,
      exactReason,
      approvalReason
    }
    diagnosticEvent("agent", "agent.deletion.authorization", {}, decision)
    return decision
  }

  private key(operation: DestructiveOperation, resource: string): string 
{
    if (operation === "move" && resource.includes("→")) 
{
      const [from, to] = resource.split("→", 2)
      return JSON.stringify([operation, canonical(from.trim()), canonical(to.trim())])
    }
    if (operation === "rename" && resource.includes(",")) 
{
      return JSON.stringify([operation, resource.split(",").map((entry) => canonical(entry.trim())).sort()])
    }
    return JSON.stringify([operation, canonical(resource)])
  }

  allows(operation: DestructiveOperation, resource: string): boolean 
{
    this.ensureSession()
    const key = this.key(operation, resource)
    if (this.session.has(key)) return true
    const home = this.projectHome()
    if (this.project.some((grant) =>
      grant.projectHome === home &&
      this.key(grant.operation, grant.resource) === key
    )) return true
    if (operation !== "remove" || !this.firstDeletionAutoAllow()) return false
    const deletionKey = this.deletionKey(resource)
    return deletionKey !== undefined && !this.deletions.some((item) =>
      JSON.stringify([item.projectHome, item.resource]) === deletionKey
    )
  }

  hasExplicitApproval(operation: DestructiveOperation, resource: string): boolean 
{
    this.ensureSession()
    const key = this.key(operation, resource)
    if (this.session.has(key)) return true
    const home = this.projectHome()
    return this.project.some((grant) =>
      grant.projectHome === home && this.key(grant.operation, grant.resource) === key
    )
  }

  async recordSuccessfulAutomaticDeletion(resource: string): Promise<void> 
{
    this.ensureSession()
    const relative = this.projectRelative(resource)
    if (!relative) return
    const home = this.projectHome()
    const existing = this.deletions.find((item) => item.projectHome === home && item.resource === relative)
    const timestamp = new Date().toISOString()
    const item: SuccessfulFileDeletion = existing
      ? { ...existing, timestamp, count: existing.count + 1 }
      : { projectHome: home, resource: relative, timestamp, sessionId: this.currentSessionId, count: 1 }
    this.deletions = existing
      ? this.deletions.map((entry) => entry === existing ? item : entry)
      : [...this.deletions, item]
    this.sessionDeletions.set(this.currentSessionId, this.deletions)
    const all = [...this.sessionDeletions.values()].flat()
    await this.memento?.update(SESSION_FILE_DELETIONS_KEY, all)
  }

  async add(operation: DestructiveOperation, resource: string, lifetime: "session" | "project"): Promise<void> 
{
    this.ensureSession()
    const approval: DestructiveApproval = {
      operation,
      resource: canonical(resource),
      lifetime,
      ...(lifetime === "project" ? { projectHome: this.projectHome() } : {})
    }
    if (lifetime === "session") 
{
      this.session.set(this.key(operation, resource), approval)
      return
    }
    const key = this.key(operation, resource)
    if (this.project.some((grant) => grant.projectHome === approval.projectHome && this.key(grant.operation, grant.resource) === key)) return
    this.project = [...this.project, approval]
    await this.memento?.update(DESTRUCTIVE_PROJECT_APPROVALS_KEY, this.project)
  }

  async revokeProject(match: (approval: DestructiveApproval) => boolean = () => true): Promise<number> 
{
    const removed = this.project.filter(match)
    if (!removed.length) return 0
    this.project = this.project.filter((approval) => !removed.includes(approval))
    await this.memento?.update(DESTRUCTIVE_PROJECT_APPROVALS_KEY, this.project)
    return removed.length
  }

  projectApprovals(): DestructiveApproval[] 
{
    return [...this.project]
  }
}
