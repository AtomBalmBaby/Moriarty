import fs from "fs"
import path from "path"

/** The typed requests a persistent approval can be recorded for. One authoritative list, so the whitelist and
 *  the store cannot drift apart as operations are added. */
export const GIT_APPROVAL_KINDS = ["push", "commit", "prepare_commit", "create_branch", "switch_branch", "merge", "merge_continue", "merge_abort", "git_mutation"] as const
export type GitApprovalKind = (typeof GIT_APPROVAL_KINDS)[number]
export type GitApprovalLifetime = "session" | "project"

export interface GitApprovalGrant {
  kind: GitApprovalKind
  repository: string
  lifetime: GitApprovalLifetime
  sessionId?: string
  projectHome?: string
}

export interface GitApprovalMemento {
  get<T>(key: string): T | undefined
  update(key: string, value: unknown): PromiseLike<void>
}

export const GIT_PROJECT_APPROVALS_KEY = "moriarty.gitProjectApprovals"
export const GIT_SESSION_APPROVALS_KEY = "moriarty.gitSessionApprovals"

const canonical = (repository: string): string => 
{
  const absolute = path.resolve(repository)
  try 
{
    return fs.realpathSync.native(absolute)
  }
 catch 
{
    return absolute
  }
}

const isGrant = (value: unknown): value is GitApprovalGrant => 
{
  if (!value || typeof value !== "object") return false
  const grant = value as Partial<GitApprovalGrant>
  return (
    (grant.kind === "push" || grant.kind === "commit" || grant.kind === "prepare_commit" || grant.kind === "create_branch" || grant.kind === "switch_branch") &&
    typeof grant.repository === "string" &&
    (typeof grant.projectHome === "string" || typeof grant.sessionId === "string")
  )
}

export class GitApprovalStore 
{
  private readonly session = new Map<string, GitApprovalGrant>()
  private project: GitApprovalGrant[]
  private sessionStored: GitApprovalGrant[]

  constructor(
    private readonly memento: GitApprovalMemento | undefined,
    private readonly projectHome: () => string,
    private readonly sessionKey: () => string
  ) 
{
    const saved = memento?.get<unknown>(GIT_PROJECT_APPROVALS_KEY)
    this.project = Array.isArray(saved) ? saved.filter(isGrant).map((grant) => ({ ...grant, lifetime: "project" as const })) : []
    const savedSession = memento?.get<unknown>(GIT_SESSION_APPROVALS_KEY)
    this.sessionStored = Array.isArray(savedSession) ? savedSession.filter(isGrant).map((grant) => ({ ...grant, lifetime: "session" as const })) : []
  }

  private key(kind: GitApprovalKind, repository: string): string 
{
    return JSON.stringify([kind, canonical(repository)])
  }

  allows(kind: GitApprovalKind, repository: string): boolean 
{
    const key = this.key(kind, repository)
    const conversation = this.sessionKey()
    if (this.session.has(JSON.stringify([conversation, key])) || this.sessionStored.some((grant) =>
      grant.sessionId === conversation &&
      this.key(grant.kind, grant.repository) === key
    )) return true
    const home = this.projectHome()
    return this.project.some((grant) =>
      grant.projectHome === home &&
      this.key(grant.kind, grant.repository) === key
    )
  }

  async add(kind: GitApprovalKind, repository: string, lifetime: GitApprovalLifetime): Promise<void> 
{
    const conversation = this.sessionKey()
    const grant: GitApprovalGrant = {
      kind,
      repository: canonical(repository),
      lifetime,
      ...(lifetime === "session" ? { sessionId: conversation } : {}),
      ...(lifetime === "project" ? { projectHome: this.projectHome() } : {})
    }
    const key = this.key(kind, repository)
    if (lifetime === "session") 
{
      this.session.set(JSON.stringify([conversation, key]), grant)
      if (!this.sessionStored.some((existing) => existing.sessionId === conversation && this.key(existing.kind, existing.repository) === key)) 
{
        this.sessionStored = [...this.sessionStored, grant]
        await this.memento?.update(GIT_SESSION_APPROVALS_KEY, this.sessionStored)
      }
      return
    }
    if (this.project.some((existing) => existing.projectHome === grant.projectHome && this.key(existing.kind, existing.repository) === key)) return
    this.project = [...this.project, grant]
    await this.memento?.update(GIT_PROJECT_APPROVALS_KEY, this.project)
  }
}
