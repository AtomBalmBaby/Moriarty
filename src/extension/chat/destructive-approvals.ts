import fs from "fs"
import path from "path"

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

export const DESTRUCTIVE_PROJECT_APPROVALS_KEY = "twinny.destructiveProjectApprovals"
export const SUCCESSFUL_FILE_DELETIONS_KEY = "twinny.successfulFileDeletions"

interface SuccessfulFileDeletion {
  projectHome: string
  resource: string
}

const canonical = (resource: string): string => {
  const absolute = path.resolve(resource)
  try {
    return fs.realpathSync.native(absolute)
  } catch {
    const parent = path.dirname(absolute)
    try {
      return path.join(fs.realpathSync.native(parent), path.basename(absolute))
    } catch {
      return absolute
    }
  }
}

export class DestructiveApprovalStore {
  private readonly session = new Map<string, DestructiveApproval>()
  private project: DestructiveApproval[]
  private deletions: SuccessfulFileDeletion[]

  constructor(
    private readonly memento: DestructiveApprovalMemento | undefined,
    private readonly projectHome: () => string,
    private readonly firstDeletionAutoAllow: () => boolean = () => true
  ) {
    const saved = memento?.get<unknown>(DESTRUCTIVE_PROJECT_APPROVALS_KEY)
    this.project = Array.isArray(saved)
      ? saved.filter((value): value is DestructiveApproval => {
          if (!value || typeof value !== "object") return false
          const item = value as Partial<DestructiveApproval>
          return (item.operation === "remove" || item.operation === "move" || item.operation === "rename" || item.operation === "delete-recreate")
            && typeof item.resource === "string"
            && typeof item.projectHome === "string"
        }).map((item) => ({ ...item, lifetime: "project" as const }))
      : []
    const savedDeletions = memento?.get<unknown>(SUCCESSFUL_FILE_DELETIONS_KEY)
    this.deletions = Array.isArray(savedDeletions)
      ? savedDeletions.filter((value): value is SuccessfulFileDeletion => {
          if (!value || typeof value !== "object") return false
          const item = value as Partial<SuccessfulFileDeletion>
          return typeof item.projectHome === "string" && typeof item.resource === "string"
        })
      : []
  }

  private projectRelative(resource: string): string | undefined {
    const home = this.projectHome()
    if (!home) return undefined
    const absolute = canonical(resource)
    const canonicalHome = canonical(home)
    const relative = path.relative(canonicalHome, absolute)
    if (!relative || relative === "" || relative.startsWith(".."+path.sep) || relative === ".." || path.isAbsolute(relative)) return undefined
    return relative.split(path.sep).join("/")
  }

  private deletionKey(resource: string): string | undefined {
    const relative = this.projectRelative(resource)
    if (!relative) return undefined
    return JSON.stringify([this.projectHome(), relative])
  }

  private key(operation: DestructiveOperation, resource: string): string {
    if (operation === "move" && resource.includes("→")) {
      const [from, to] = resource.split("→", 2)
      return JSON.stringify([operation, canonical(from.trim()), canonical(to.trim())])
    }
    if (operation === "rename" && resource.includes(",")) {
      return JSON.stringify([operation, resource.split(",").map((entry) => canonical(entry.trim())).sort()])
    }
    return JSON.stringify([operation, canonical(resource)])
  }

  allows(operation: DestructiveOperation, resource: string): boolean {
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

  async recordSuccessfulDeletion(resource: string): Promise<void> {
    const relative = this.projectRelative(resource)
    if (!relative) return
    const home = this.projectHome()
    if (this.deletions.some((item) => item.projectHome === home && item.resource === relative)) return
    this.deletions = [...this.deletions, { projectHome: home, resource: relative }]
    await this.memento?.update(SUCCESSFUL_FILE_DELETIONS_KEY, this.deletions)
  }

  async add(operation: DestructiveOperation, resource: string, lifetime: "session" | "project"): Promise<void> {
    const approval: DestructiveApproval = {
      operation,
      resource: canonical(resource),
      lifetime,
      ...(lifetime === "project" ? { projectHome: this.projectHome() } : {})
    }
    if (lifetime === "session") {
      this.session.set(this.key(operation, resource), approval)
      return
    }
    const key = this.key(operation, resource)
    if (this.project.some((grant) => grant.projectHome === approval.projectHome && this.key(grant.operation, grant.resource) === key)) return
    this.project = [...this.project, approval]
    await this.memento?.update(DESTRUCTIVE_PROJECT_APPROVALS_KEY, this.project)
  }

  async revokeProject(match: (approval: DestructiveApproval) => boolean = () => true): Promise<number> {
    const removed = this.project.filter(match)
    if (!removed.length) return 0
    this.project = this.project.filter((approval) => !removed.includes(approval))
    await this.memento?.update(DESTRUCTIVE_PROJECT_APPROVALS_KEY, this.project)
    return removed.length
  }

  projectApprovals(): DestructiveApproval[] {
    return [...this.project]
  }
}
