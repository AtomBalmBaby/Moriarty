import fs from "fs"
import path from "path"

export type GitApprovalKind = "push" | "commit" | "prepare_commit" | "create_branch" | "switch_branch"
export type GitApprovalLifetime = "session" | "project"

export interface GitApprovalGrant {
  kind: GitApprovalKind
  repository: string
  lifetime: GitApprovalLifetime
  projectHome?: string
}

export interface GitApprovalMemento {
  get<T>(key: string): T | undefined
  update(key: string, value: unknown): PromiseLike<void>
}

export const GIT_PROJECT_APPROVALS_KEY = "twinny.gitProjectApprovals"

const canonical = (repository: string): string => {
  const absolute = path.resolve(repository)
  try {
    return fs.realpathSync.native(absolute)
  } catch {
    return absolute
  }
}

const isGrant = (value: unknown): value is GitApprovalGrant => {
  if (!value || typeof value !== "object") return false
  const grant = value as Partial<GitApprovalGrant>
  return (
    (grant.kind === "push" || grant.kind === "commit" || grant.kind === "prepare_commit" || grant.kind === "create_branch" || grant.kind === "switch_branch") &&
    typeof grant.repository === "string" &&
    typeof grant.projectHome === "string"
  )
}

export class GitApprovalStore {
  private readonly session = new Map<string, GitApprovalGrant>()
  private project: GitApprovalGrant[]

  constructor(
    private readonly memento: GitApprovalMemento | undefined,
    private readonly projectHome: () => string
  ) {
    const saved = memento?.get<unknown>(GIT_PROJECT_APPROVALS_KEY)
    this.project = Array.isArray(saved) ? saved.filter(isGrant).map((grant) => ({ ...grant, lifetime: "project" as const })) : []
  }

  private key(kind: GitApprovalKind, repository: string): string {
    return JSON.stringify([kind, canonical(repository)])
  }

  allows(kind: GitApprovalKind, repository: string): boolean {
    const key = this.key(kind, repository)
    if (this.session.has(key)) return true
    const home = this.projectHome()
    return this.project.some((grant) =>
      grant.projectHome === home &&
      this.key(grant.kind, grant.repository) === key
    )
  }

  async add(kind: GitApprovalKind, repository: string, lifetime: GitApprovalLifetime): Promise<void> {
    const grant: GitApprovalGrant = {
      kind,
      repository: canonical(repository),
      lifetime,
      ...(lifetime === "project" ? { projectHome: this.projectHome() } : {})
    }
    const key = this.key(kind, repository)
    if (lifetime === "session") {
      this.session.set(key, grant)
      return
    }
    if (this.project.some((existing) => existing.projectHome === grant.projectHome && this.key(existing.kind, existing.repository) === key)) return
    this.project = [...this.project, grant]
    await this.memento?.update(GIT_PROJECT_APPROVALS_KEY, this.project)
  }
}
