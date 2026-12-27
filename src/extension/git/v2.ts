import path from "path"
import { moriartyHierarchy, type MoriartyHierarchyRegistry, type MoriartyNamespaceContract } from "../hierarchical/registry"
import { registerUniversalParameterVocabulary } from "../hierarchical/vocabulary"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import type { ToolArguments, ToolErrorCode } from "../tools/arguments"
import type { WorkspaceView } from "../tools/view"
import { toolInstructionCatalog } from "../tools/tool-instructions"
import { hierarchicalToolActivity } from "../../common/tool-activity"

import { claimGitRequestsForCall, type GitMutationRequest } from "../tools/operation-authorization"
import { createHierarchicalGitExecutionService, gitCallIsReadOnly, toolCodeOfGitRefusal, type GitMergeCall, type GitPushCall, type GitServiceOptions } from "./hierarchical-service"

const firstText = (args: ToolArguments, names: string[]): string | undefined => {
  for (const name of names) {
    const value = args[name]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

const normalizeArrayArguments = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value as string[] : undefined

/** The shared class the dispatcher reads for a Git condition. An authoritative refusal keeps its own class, so an
 *  authorization refusal or an execution failure is never reported as an argument fault the model could repair. */
const hostCodeOf = (code: string): ToolErrorCode => {
  const shared = toolCodeOfGitRefusal(code)
  if (shared) return shared
  if (code === "MISSING_ARGUMENT") return "missing_argument"
  if (code === "INVALID_INVOCATION") return "malformed_arguments"
  if (code === "INVALID_ARGUMENT" || code === "UNKNOWN_ARGUMENT") return "invalid_argument_type"
  return "application_failed"
}

const jsonError = (code: string, message: string, recovery: string, executed = false, summary?: string): ToolResult => ({
  output: JSON.stringify({ ok: false, error: { code, message, recovery, executed } }),
  error: { code: hostCodeOf(code), message, executed },
  summary: summary ?? `git · ${message}`,
  failed: true
})

/** One handler's answer at the common boundary. A service refusal keeps its own authoritative code, message and
 *  recovery, so the hierarchy never replaces a real fault with a generic invocation failure. */
const envelope = (resultType: string, result: unknown): Record<string, unknown> => {
  if (result && typeof result === "object" && "code" in result) {
    const refusal = result as { code: string; executed?: boolean; summary?: string; output?: string }
    return { ok: false, error: { code: refusal.code, message: refusal.summary ?? refusal.code, recovery: refusal.output ?? "", executed: refusal.executed === true, retryable: false } }
  }
  return { ok: true, resultType, result }
}

const success = (result: unknown, summary: string, raw?: unknown): ToolResult => ({
  output: JSON.stringify({ ok: true, result }),
  summary,
  ...(raw === undefined ? {} : { rawOutput: typeof raw === "string" ? raw : JSON.stringify(raw) })
})

/** The fields of a successful Git reading that stay as retained evidence rather than being delivered: the index
 *  inventory, the intended file lists and the authorization basis. Every other field keeps the shape it always
 *  had, so a consumer reads the same result it did before. Nothing is discarded: the whole reading is kept as the
 *  observation's raw output and stays retrievable through the evidence mechanisms. */
const RETAINED_FIELDS: Record<string, readonly string[]> = {
  git_commit_prepared: ["entries", "basis"],
  git_commit: ["intendedFiles", "committedFiles", "basis"],
  git_push: ["basis"]
}

/** The delivered view of a reading, with its retained fields left out. Undefined when nothing is retained. */
const sparseOf = (kind: string, reading: Record<string, unknown>): Record<string, unknown> | undefined => {
  const retained = RETAINED_FIELDS[kind]
  if (retained === undefined) return undefined
  const view: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(reading))
    if (!retained.includes(field)) view[field] = value
  return view
}

const runRegisteredGit = async (service: ReturnType<typeof createHierarchicalGitExecutionService>, view: WorkspaceView, context: ToolContext | undefined, parts: string[], resultType: string, recovery: string, mutation?: string, hostKey = ""): Promise<Record<string, unknown>> => {
  if (mutation !== undefined) {
    const request: GitMutationRequest = { kind: "git_mutation", absolute: path.resolve(view.root), operation: mutation }
    if (!claimGitRequestsForCall(context?.write, request, hostKey))
      return { ok: false, error: { code: "git_mutation_not_authorized", message: `Git ${mutation} is not authorized`, recovery: "Obtain write authorization for this Git operation and retry.", executed: false } }
  }
  const answer = await service.runGit(view.root, parts, context?.signal)
  if (answer.exitCode === 0) return { ok: true, resultType, result: answer.output.trim() ? answer.output : "" }
  return { ok: false, error: { code: "GIT_COMMAND_FAILED", message: `Git ${parts[0]} failed`, recovery, executed: true, exitCode: answer.exitCode, output: answer.output } }
}

/**
 * The git namespace contract: its declaration. One contract is read by both the
 * declaration-only path and the implementation binding, so no second description of
 * the capability exists and existing consumers read the same inventory.
 */
export const gitNamespaceContract = (): MoriartyNamespaceContract => ({
    name: "git",
    purpose: "Repository inspection and Moriarty-authorized Git mutations.",
    manual: "Use git.status(), git.inspect(), git.log(), git.diff(), git.fetch(), git.pull(), git.push(), git.remote(), git.branch(), git.commit(), git.prepare_commit(), git.merge(), git.restore(), git.reset(), git.rebase(), git.cherry_pick(), git.revert(), git.stash(), git.tag(), git.worktree(), or git.blame(). Call git.man() for discovery.",
    resources: [
      { name: "merge", parent: "git", purpose: "Git's existing merge state.", methods: [
        { name: "continue", purpose: "Complete the existing merge.", parameters: [{ name: "repository", optional: true }, { name: "paths", optional: true, type: "array", positional: true, variadic: true }, { name: "message", optional: true, type: "string" }], resultType: "git_merge", manual: "Uses Git's existing merge state and settles only selected conflict paths." },
        { name: "abort", purpose: "Abort the existing merge.", parameters: [{ name: "repository", optional: true }], resultType: "git_merge", manual: "Restores the pre-merge state while preserving unrelated work." },
        { name: "status", purpose: "Read Git's existing merge state.", parameters: [{ name: "repository", optional: true }], resultType: "git_merge", manual: "Reports the repository merge state without mutating it." }
      ], manual: "The merge lifecycle reads and acts on Git's existing MERGE_HEAD and index state." }
    ],
    methods: [
      { name: "status", purpose: "Read repository status.", parameters: [{ name: "repository", optional: true }], resultType: "git_status", manual: "Returns staged, unstaged, untracked paths and repository state." },
      { name: "inspect", purpose: "Inspect selected repository paths.", parameters: [{ name: "paths", optional: true, type: "array", positional: true, variadic: true }, { name: "repository", optional: true, type: "string" }], resultType: "git_inspect", manual: "git.inspect(\"src/a.ts\") inspects the named paths; omit paths for a concise repository summary." },
      { name: "prepare_commit", purpose: "Prepare an isolated commit transaction.", parameters: [{ name: "paths", optional: false, type: "array", positional: true, variadic: true }, { name: "message", optional: true, type: "string" }, { name: "explicitChoice", optional: true, type: "boolean" }, { name: "repository", optional: true, type: "string" }], resultType: "git_commit_prepared", manual: "Names exact paths and returns operationId for commit. git.prepare_commit(\"src/a.ts\",\"src/b.ts\") stages the exact paths; explicitChoice states an explicit authorship choice for exactly those paths." },
      { name: "commit", purpose: "Execute an authorized prepared commit.", parameters: [{ name: "operationId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "git_commit", manual: "Uses the operationId from git.prepare_commit(). Authorization is revalidated at execution. git.commit(\"<operationId>\") names it directly." },
      { name: "push", purpose: "Publish a prepared or existing commit.", parameters: [{ name: "operationId", optional: true, type: "string" }, { name: "remote", optional: true, type: "string" }, { name: "branch", optional: true, type: "string" }, { name: "repository", optional: true, type: "string" }, { name: "commitSha", optional: true, type: "string" }], resultType: "git_push", manual: "A push never creates or substitutes a commit; commitSha names the exact commit to publish." },
      { name: "create_branch", purpose: "Create a local branch.", parameters: [{ name: "branch", optional: false, type: "string" }], resultType: "git_branch_created", manual: "Creates a local branch from the current HEAD." },
      { name: "switch_branch", purpose: "Switch the local branch.", parameters: [{ name: "branch", optional: false, type: "string" }], resultType: "git_branch_switched", manual: "Switches only to an existing or already created local branch." },
      { name: "log", purpose: "Inspect commit history.", parameters: [{ name: "revision", optional: true, type: "string", shorthandIndex: 0 }, { name: "range", optional: true, type: "string" }, { name: "path", optional: true, type: "string" }, { name: "limit", optional: true, type: "integer" }], resultType: "git_log", manual: "git.log(limit=5) returns bounded oneline history; git.log(main) names the revision directly." },
      { name: "diff", purpose: "Inspect differences.", parameters: [{ name: "range", optional: true, type: "string", shorthandIndex: 0 }, { name: "paths", optional: true, type: "array", positional: true, variadic: true }, { name: "staged", optional: true, type: "boolean" }], resultType: "git_diff", manual: "git.diff(range) shows bounded differences; name paths to bound the diff." },
      { name: "fetch", purpose: "Fetch remote changes.", parameters: [{ name: "remote", optional: true, type: "string", shorthandIndex: 0 }, { name: "branch", optional: true, type: "string" }, { name: "prune", optional: true, type: "boolean" }, { name: "tags", optional: true, type: "boolean" }], resultType: "git_fetch", manual: "git.fetch(origin,prune=true) fetches the named remote and optional branch." },
      { name: "pull", purpose: "Fetch and integrate changes.", parameters: [{ name: "remote", optional: true, type: "string" }, { name: "branch", optional: true, type: "string" }, { name: "rebase", optional: true, type: "boolean" }], resultType: "git_pull", manual: "Pulls the configured or named remote branch." },
      { name: "remote", purpose: "List or manage remotes.", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0, default: "list" }, { name: "name", optional: true, type: "string" }, { name: "url", optional: true, type: "string" }], resultType: "git_remote", manual: "git.remote() lists remotes; supports add, remove and set_url with name and, where required, url." },
      { name: "branch", purpose: "List or manage branches.", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0, default: "list" }, { name: "name", optional: true, type: "string" }, { name: "newName", optional: true, type: "string" }, { name: "all", optional: true, type: "boolean" }], resultType: "git_branch", manual: "git.branch() lists local or all branches; supports create, switch, rename and delete with name and newName." },
      { name: "restore", purpose: "Restore named paths.", parameters: [{ name: "paths", optional: false, type: "array", positional: true, variadic: true }, { name: "staged", optional: true, type: "boolean" }, { name: "revision", optional: true, type: "string" }], resultType: "git_restore", manual: "git.restore(\"src/a.ts\") restores the named working-tree or staged paths." },
      { name: "reset", purpose: "Reset branch or staged state.", parameters: [{ name: "mode", optional: true, type: "string", default: "mixed" }, { name: "revision", optional: true, type: "string", shorthandIndex: 0 }, { name: "paths", optional: true, type: "array", positional: true, variadic: true }], resultType: "git_reset", manual: "Supports soft and mixed reset; hard reset is not exposed." },
      { name: "rebase", purpose: "Rebase or continue the rebase lifecycle.", parameters: [{ name: "upstream", optional: true, type: "string", shorthandIndex: 0 }, { name: "action", optional: true, type: "string", default: "start" }], resultType: "git_rebase", manual: "Rebases onto upstream or continues, aborts or skips an in-progress rebase with action." },
      { name: "cherry_pick", purpose: "Cherry-pick or continue the lifecycle.", parameters: [{ name: "revision", optional: true, type: "string", shorthandIndex: 0 }, { name: "action", optional: true, type: "string", default: "pick" }], resultType: "git_cherry_pick", manual: "Applies revision or continues or aborts with action." },
      { name: "revert", purpose: "Revert or continue the lifecycle.", parameters: [{ name: "revision", optional: true, type: "string", shorthandIndex: 0 }, { name: "action", optional: true, type: "string", default: "revert" }], resultType: "git_revert", manual: "Creates a revert commit or continues or aborts with action." },
      { name: "stash", purpose: "Inspect or manage stashes.", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0, default: "list" }, { name: "name", optional: true, type: "string" }], resultType: "git_stash", manual: "git.stash() lists stashes; supports push, pop, apply, drop and clear." },
      { name: "tag", purpose: "List or manage tags.", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0, default: "list" }, { name: "name", optional: true, type: "string" }, { name: "revision", optional: true, type: "string" }], resultType: "git_tag", manual: "git.tag() lists tags; supports create and delete with name and optional revision." },
      { name: "worktree", purpose: "List or manage worktrees.", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0, default: "list" }, { name: "path", optional: true, type: "string" }, { name: "revision", optional: true, type: "string" }], resultType: "git_worktree", manual: "git.worktree() lists worktrees; supports add, remove and prune with path and optional revision." },
      { name: "blame", purpose: "Inspect line attribution.", parameters: [{ name: "path", optional: false, type: "string", shorthandIndex: 0 }, { name: "revision", optional: true, type: "string" }], resultType: "git_blame", manual: "Blames a repository-relative path." },
      { name: "merge", purpose: "Merge a branch into the checked-out branch.", parameters: [{ name: "branch", optional: true, type: "string", shorthandIndex: 0 }, { name: "remoteBranch", optional: true, type: "string" }, { name: "repository", optional: true }, { name: "message", optional: true, type: "string" }, { name: "noFastForward", optional: true, type: "boolean" }, { name: "onlyFastForward", optional: true, type: "boolean" }], resultType: "git_merge", manual: "Merges the named branch into the checked-out branch, naming exactly one of `branch` (a local branch) or `remoteBranch` (a remote-tracking ref such as origin/feature/example). A conflict is what the merge came to: the reading reports the unsettled paths, their kinds, and the continuation operations. Unrelated working-tree work is never stashed or discarded. git.merge(\"feature/example\") names the branch directly." },
      { name: "man", purpose: "Retrieve scoped Git usage instructions.", parameters: [{ name: "address", optional: true, type: "string", shorthandIndex: 0 }], resultType: "moriarty_manual", manual: "Use git.man() or git.commit.man()." }
    ]
})

/** The git implementation handlers, bound onto the declared contract by existing
 *  consumers and by a capability provider's lazy initialization upon invocation. */
const gitHandlers = (
  service: ReturnType<typeof createHierarchicalGitExecutionService>,
  view: WorkspaceView,
  context?: ToolContext,
  hostKey = ""
): Record<string, (args: Record<string, unknown>) => Promise<unknown>> => ({
    status: async (args) => { const result = await service.status(typeof args.repository === "string" ? args.repository : undefined, context?.signal); return envelope("git_status", result) },
    inspect: async (args) => { const paths = Array.isArray(args.paths) ? args.paths as string[] : []; const result = await service.inspect(paths, typeof args.repository === "string" ? args.repository : undefined, context?.signal); return envelope("git_inspect", result) },
    prepare_commit: async (args) => { const paths = Array.isArray(args.paths) ? args.paths as string[] : []; const result = await service.prepareCommit({ paths, repository: typeof args.repository === "string" ? args.repository : undefined, message: typeof args.message === "string" ? args.message : undefined, explicitChoice: args.explicitChoice === true }, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_commit_prepared", result) },
    commit: async (args) => { const operationId = typeof args.operationId === "string" ? args.operationId : ""; const result = await service.commit(operationId, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_commit", result) },
    push: async (args) => { const call: GitPushCall = { repository: typeof args.repository === "string" ? args.repository : undefined, operationId: typeof args.operationId === "string" ? args.operationId : undefined, remote: typeof args.remote === "string" ? args.remote : undefined, branch: typeof args.branch === "string" ? args.branch : undefined, commitSha: typeof args.commitSha === "string" ? args.commitSha : undefined }; const result = await service.push(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_push", result) },
    create_branch: async (args) => { const result = await service.createBranch(String(args.branch ?? ""), context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_branch_created", result) },
    switch_branch: async (args) => { const result = await service.switchBranch(String(args.branch ?? ""), context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_branch_switched", result) },
    log: async (args) => { const parts = ["log", "--no-decorate", "--format=%h%x09%ad%x09%an%x09%s", "--date=short"]; if (typeof args.limit === "number") parts.push(`-${Math.max(1, Math.min(1000, Math.floor(args.limit)))}`); if (typeof args.range === "string") parts.push(args.range); else if (typeof args.revision === "string") parts.push(args.revision); if (typeof args.path === "string") parts.push("--", args.path); return runRegisteredGit(service, view, context, parts, "git_log", "Check the revision, range or path and retry.") },
    diff: async (args) => { const parts = ["diff", ...(args.staged === true ? ["--cached"] : []), ...(typeof args.range === "string" ? [args.range] : [])]; if (Array.isArray(args.paths)) parts.push("--", ...(args.paths as string[])); return runRegisteredGit(service, view, context, parts, "git_diff", "Check the range and paths and retry.") },
    fetch: async (args) => { const parts = ["fetch", ...(args.prune === true ? ["--prune"] : []), ...(args.tags === true ? ["--tags"] : []), typeof args.remote === "string" ? args.remote : "origin", ...(typeof args.branch === "string" ? [args.branch] : [])]; return runRegisteredGit(service, view, context, parts, "git_fetch", "Check the remote and credentials and retry.", "fetch", hostKey) },
    pull: async (args) => { const parts = ["pull", ...(args.rebase === true ? ["--rebase"] : []), typeof args.remote === "string" ? args.remote : "origin", ...(typeof args.branch === "string" ? [args.branch] : [])]; return runRegisteredGit(service, view, context, parts, "git_pull", "Resolve conflicts or use git.status() and retry.", "pull", hostKey) },
    remote: async (args) => {
      const action = typeof args.action === "string" ? args.action : "list"
      if (action === "list") return runRegisteredGit(service, view, context, typeof args.name === "string" ? ["remote", "get-url", args.name] : ["remote", "-v"], "git_remote", "Check the remote name and retry.")
      const name = typeof args.name === "string" ? args.name : ""
      if (!name) return { ok: false, error: { code: "MISSING_ARGUMENT", message: "remote action needs name", recovery: "Send name as the remote name.", executed: false } }
      if (action === "add") { const url = typeof args.url === "string" ? args.url : ""; if (!url) return { ok: false, error: { code: "MISSING_ARGUMENT", message: "remote add needs url", recovery: "Send url as the remote URL.", executed: false } }; return runRegisteredGit(service, view, context, ["remote", "add", name, url], "git_remote", "Check the remote name and URL.", "remote_add", hostKey) }
      if (action === "remove") return runRegisteredGit(service, view, context, ["remote", "remove", name], "git_remote", "Check the remote name.", "remote_remove", hostKey)
      if (action === "set_url") { const url = typeof args.url === "string" ? args.url : ""; if (!url) return { ok: false, error: { code: "MISSING_ARGUMENT", message: "remote set_url needs url", recovery: "Send url as the new remote URL.", executed: false } }; return runRegisteredGit(service, view, context, ["remote", "set-url", name, url], "git_remote", "Check the remote name and URL.", "remote_set_url", hostKey) }
      return { ok: false, error: { code: "INVALID_ARGUMENT", message: "Unsupported remote action", recovery: "Use list, add, remove or set_url.", executed: false } }
    },
    branch: async (args) => {
      const action = typeof args.action === "string" ? args.action : "list"
      if (action === "list") return runRegisteredGit(service, view, context, ["branch", "-vv", ...(args.all === true ? ["-a"] : [])], "git_branch", "Use git.status() to inspect the current branch.")
      const name = typeof args.name === "string" ? args.name : ""
      if (!name) return { ok: false, error: { code: "MISSING_ARGUMENT", message: "branch action needs name", recovery: "Send name as the branch name.", executed: false } }
      if (action === "create") return runRegisteredGit(service, view, context, ["branch", name], "git_branch", "Check the branch name.", "branch_create", hostKey)
      if (action === "switch") return runRegisteredGit(service, view, context, ["switch", name], "git_branch", "Check the branch name.", "branch_switch", hostKey)
      if (action === "rename") { const newName = typeof args.newName === "string" ? args.newName : ""; if (!newName) return { ok: false, error: { code: "MISSING_ARGUMENT", message: "branch rename needs newName", recovery: "Send newName as the target branch name.", executed: false } }; return runRegisteredGit(service, view, context, ["branch", "-m", name, newName], "git_branch", "Check the source and target branch names.", "branch_rename", hostKey) }
      if (action === "delete") return runRegisteredGit(service, view, context, ["branch", "-d", name], "git_branch", "Check the branch name; use force only through a specialist workflow.", "branch_delete", hostKey)
      return { ok: false, error: { code: "INVALID_ARGUMENT", message: "Unsupported branch action", recovery: "Use list, create, switch, rename or delete.", executed: false } }
    },
    restore: async (args) => { const paths = Array.isArray(args.paths) ? args.paths as string[] : []; if (!paths.length) return { ok: false, error: { code: "MISSING_ARGUMENT", message: "restore needs paths", recovery: "Send paths as ['src/a.ts'].", executed: false } }; const parts = ["restore", ...(args.staged === true ? ["--staged"] : []), ...(typeof args.revision === "string" ? ["--source", args.revision] : []), "--", ...paths]; return runRegisteredGit(service, view, context, parts, "git_restore", "Check the paths and revision and retry.", "restore", hostKey) },
    reset: async (args) => { const mode = typeof args.mode === "string" ? args.mode : "mixed"; if (!["soft", "mixed"].includes(mode)) return { ok: false, error: { code: "INVALID_ARGUMENT", message: "Only soft and mixed reset are supported", recovery: "Omit mode or use mode=soft.", executed: false } }; const revision = typeof args.revision === "string" ? args.revision : "HEAD"; const parts = ["reset", `--${mode}`, revision, ...(Array.isArray(args.paths) ? ["--", ...(args.paths as string[])] : [])]; return runRegisteredGit(service, view, context, parts, "git_reset", "Check the revision and paths and retry.", "reset", hostKey) },
    rebase: async (args) => { const action = typeof args.action === "string" ? args.action : "start"; if (action === "continue") return runRegisteredGit(service, view, context, ["rebase", "--continue"], "git_rebase", "Resolve conflicts and inspect status.", "rebase_continue", hostKey); if (action === "abort") return runRegisteredGit(service, view, context, ["rebase", "--abort"], "git_rebase", "Inspect status after abort.", "rebase_abort", hostKey); if (action === "skip") return runRegisteredGit(service, view, context, ["rebase", "--skip"], "git_rebase", "Inspect status after skip.", "rebase_skip", hostKey); if (typeof args.upstream === "string") return runRegisteredGit(service, view, context, ["rebase", args.upstream], "git_rebase", "Resolve conflicts and inspect status.", "rebase", hostKey); return { ok: false, error: { code: "MISSING_ARGUMENT", message: "rebase needs upstream or action", recovery: "Send upstream or action=continue, abort or skip.", executed: false } } },
    cherry_pick: async (args) => { const action = typeof args.action === "string" ? args.action : "pick"; if (action === "continue") return runRegisteredGit(service, view, context, ["cherry-pick", "--continue"], "git_cherry_pick", "Inspect status after continuation.", "cherry_pick_continue", hostKey); if (action === "abort") return runRegisteredGit(service, view, context, ["cherry-pick", "--abort"], "git_cherry_pick", "Inspect status after abort.", "cherry_pick_abort", hostKey); if (typeof args.revision === "string") return runRegisteredGit(service, view, context, ["cherry-pick", args.revision], "git_cherry_pick", "Resolve conflicts and inspect status.", "cherry_pick", hostKey); return { ok: false, error: { code: "MISSING_ARGUMENT", message: "cherry_pick needs revision or action", recovery: "Send revision or action=continue or abort.", executed: false } } },
    revert: async (args) => { const action = typeof args.action === "string" ? args.action : "revert"; if (action === "continue") return runRegisteredGit(service, view, context, ["revert", "--continue"], "git_revert", "Inspect status after continuation.", "revert_continue", hostKey); if (action === "abort") return runRegisteredGit(service, view, context, ["revert", "--abort"], "git_revert", "Inspect status after abort.", "revert_abort", hostKey); if (typeof args.revision === "string") return runRegisteredGit(service, view, context, ["revert", "--no-edit", args.revision], "git_revert", "Resolve conflicts and inspect status.", "revert", hostKey); return { ok: false, error: { code: "MISSING_ARGUMENT", message: "revert needs revision or action", recovery: "Send revision or action=continue or abort.", executed: false } } },
    stash: async (args) => { const action = typeof args.action === "string" ? args.action : "list"; if (!["list", "push", "pop", "apply", "drop", "clear"].includes(action)) return { ok: false, error: { code: "INVALID_ARGUMENT", message: "Unsupported stash action", recovery: "Use list, push, pop, apply, drop or clear.", executed: false } }; const parts = ["stash", action, ...(action === "push" && typeof args.name === "string" ? ["-m", args.name] : []), ...(action === "drop" && typeof args.name === "string" ? [args.name] : [])]; return runRegisteredGit(service, view, context, parts, "git_stash", "Inspect git.status() before retrying.", action === "list" ? undefined : "stash", hostKey) },
    tag: async (args) => { const action = typeof args.action === "string" ? args.action : "list"; if (action === "list") return runRegisteredGit(service, view, context, typeof args.name === "string" ? ["tag", "-n", "--list", args.name] : ["tag", "--list"], "git_tag", "Check the tag name and retry."); if (typeof args.name !== "string") return { ok: false, error: { code: "MISSING_ARGUMENT", message: "tag action needs name", recovery: "Send name as the tag name.", executed: false } }; if (action === "create") return runRegisteredGit(service, view, context, ["tag", args.name, ...(typeof args.revision === "string" ? [args.revision] : [])], "git_tag", "Check the tag name and revision.", "tag_create", hostKey); if (action === "delete") return runRegisteredGit(service, view, context, ["tag", "-d", args.name], "git_tag", "Check the tag name.", "tag_delete", hostKey); return { ok: false, error: { code: "INVALID_ARGUMENT", message: "Unsupported tag action", recovery: "Use list, create or delete.", executed: false } } },
    worktree: async (args) => { const action = typeof args.action === "string" ? args.action : "list"; if (action === "list") return runRegisteredGit(service, view, context, ["worktree", "list", "--porcelain"], "git_worktree", "Retry in the repository."); if (action === "prune") return runRegisteredGit(service, view, context, ["worktree", "prune"], "git_worktree", "Inspect linked worktrees afterward.", "worktree_prune", hostKey); const path = typeof args.path === "string" ? args.path : ""; if (!path) return { ok: false, error: { code: "MISSING_ARGUMENT", message: "worktree action needs path", recovery: "Send path as the worktree path.", executed: false } }; if (action === "add") return runRegisteredGit(service, view, context, ["worktree", "add", path, ...(typeof args.revision === "string" ? [args.revision] : [])], "git_worktree", "Check the path and revision.", "worktree_add", hostKey); if (action === "remove") return runRegisteredGit(service, view, context, ["worktree", "remove", path], "git_worktree", "Check the worktree path.", "worktree_remove", hostKey); return { ok: false, error: { code: "INVALID_ARGUMENT", message: "Unsupported worktree action", recovery: "Use list, add, remove or prune.", executed: false } } },
    blame: async (args) => typeof args.path === "string" ? runRegisteredGit(service, view, context, ["blame", ...(typeof args.revision === "string" ? [args.revision] : []), "--", args.path], "git_blame", "Check the path and revision and retry.") : { ok: false, error: { code: "MISSING_ARGUMENT", message: "blame needs a path", recovery: "Send path as src/a.ts.", executed: false } },
    merge: async (args) => { const call: GitMergeCall = { repository: typeof args.repository === "string" ? args.repository : undefined, branch: typeof args.branch === "string" ? args.branch : undefined, remoteBranch: typeof args.remoteBranch === "string" ? args.remoteBranch : undefined, message: typeof args.message === "string" ? args.message : undefined, noFastForward: args.noFastForward === true, onlyFastForward: args.onlyFastForward === true }; const result = await service.merge(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_merge", result) },
    man: async (args) => moriartyHierarchy.man(typeof args.address === "string" ? args.address : "git")
  })
/**
 * Declare the git capability without binding any implementation: the declaration is
 * established independently of the legacy chat lifecycle, so a capability provider can
 * declare it at activation and the participant can announce it when it connects.
 */
export const declareGitCapabilities = (hierarchy: MoriartyHierarchyRegistry = moriartyHierarchy): void =>
{
  registerUniversalParameterVocabulary(hierarchy)
  hierarchy.registerParameter({ name: "address", type: "string", description: "A dotted address selecting a namespace or method contract for discovery.", units: "address", constraints: "A dotted name such as git or git.commit; empty names the root." })
  hierarchy.registerParameter({ name: "operationId", type: "string", description: "The identifier returned when a commit or transaction was prepared." })
  hierarchy.registerParameter({ name: "action", type: "string", description: "A practical sub-operation: list/create/switch/rename/delete for branch and remote/tag/worktree variants; list/push/pop/apply/drop/clear for stash; continue/abort/skip for rebase or continuation lifecycles." })
  hierarchy.registerParameter({ name: "newName", type: "string", description: "The target name for branch rename." })
  hierarchy.registerParameter({ name: "url", type: "string", description: "A URL or URI used to identify a browser destination or Git remote." })
  hierarchy.registerParameter({ name: "upstream", type: "string", description: "The upstream branch or commit for rebase." })
  hierarchy.registerParameter({ name: "repository", type: "string", description: "An optional repository name or path." })
  hierarchy.registerParameter({ name: "message", type: "string", description: "The commit message text." })
  hierarchy.registerParameter({ name: "branch", type: "string", description: "A local branch name." })
  hierarchy.registerParameter({ name: "remote", type: "string", description: "A configured Git remote name." })
  hierarchy.registerParameter({ name: "commitSha", type: "string", description: "A commit object identity." }); hierarchy.registerParameter({ name: "revision", type: "string", description: "A branch, tag or commit revision selector." }); hierarchy.registerParameter({ name: "range", type: "string", description: "A revision range such as main..week51." }); hierarchy.registerParameter({ name: "prune", type: "boolean", description: "Remove stale remote-tracking references where supported." }); hierarchy.registerParameter({ name: "tags", type: "boolean", description: "Fetch or include tags where supported." }); hierarchy.registerParameter({ name: "setUpstream", type: "boolean", description: "Set or update the tracking branch where supported." });
  hierarchy.registerParameter({ name: "expression", type: "string", description: "A safe JavaScript-like hierarchical invocation expression." })
  hierarchy.registerParameter({ name: "explicitChoice", type: "boolean", description: "An explicit authorship choice for the exact named paths: the named scope is committed as the operator stated it, and the recorded ownership is retained for inspection rather than used to override that stated scope." })
  hierarchy.registerParameter({ name: "noFastForward", type: "boolean", description: "Ask for a merge commit even where a fast-forward is possible. Absent means the merge takes a fast-forward when one is possible.", constraints: "A plain boolean; never combined with `onlyFastForward` in one call." })
  hierarchy.registerParameter({ name: "onlyFastForward", type: "boolean", description: "Refuse to merge unless a fast-forward is possible. Absent means the merge takes a fast-forward when one is possible.", constraints: "A plain boolean; never combined with `noFastForward` in one call." })
  hierarchy.registerParameter({ name: "remoteBranch", type: "string", description: "A remote-tracking branch reference: the remote and the branch it holds, such as origin/feature/example. Distinct from `branch`, which names a local branch.", constraints: "A plain string naming one ref; never combined with `branch` in one call." })
  hierarchy.registerNamespace(gitNamespaceContract())
  hierarchy.registerResult({ type: "git_status", fields: ["branch", "changed", "untracked"], operations: ["man"], manual: "Repository status result." })
  hierarchy.registerResult({ type: "git_commit", fields: ["operationId", "state", "commit", "omittedFiles"], operations: ["man"], manual: "Commit result with exact committed and omitted inventories." })
  hierarchy.registerResult({ type: "git_merge", fields: ["outcome", "sourceBranch", "destinationBranch", "previousHead", "head", "mergeCommit", "inProgress", "conflicts", "continuation"], operations: ["man"], manual: "Merge result: the outcome, what HEAD held before and holds now, and whether the merge is still in progress." })
}

/** Bind the git implementation onto the declared contract. Existing consumers keep
 *  their own binding exactly as before; a capability provider binds lazily upon invocation. */
export const bindGitHandlers = (
  service: ReturnType<typeof createHierarchicalGitExecutionService>,
  view: WorkspaceView,
  context?: ToolContext,
  hostKey = "",
  hierarchy: MoriartyHierarchyRegistry = moriartyHierarchy
): void =>
{
  hierarchy.registerNamespace(gitNamespaceContract(), gitHandlers(service, view, context, hostKey))
  hierarchy.registerReceiverHandler("git", "merge.continue", async (args) => {
    const call: GitMergeCall = { repository: typeof args.repository === "string" ? args.repository : undefined, paths: Array.isArray(args.paths) ? args.paths as string[] : undefined, message: typeof args.message === "string" ? args.message : undefined }
    const result = await service.mergeContinue(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
    return envelope("git_merge", result)
  })
  hierarchy.registerReceiverHandler("git", "merge.abort", async (args) => {
    const call: GitMergeCall = { repository: typeof args.repository === "string" ? args.repository : undefined }
    const result = await service.mergeAbort(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
    return envelope("git_merge", result)
  })
  hierarchy.registerReceiverHandler("git", "merge.status", async (args) => {
    const result = await service.mergeStatus({ repository: typeof args.repository === "string" ? args.repository : undefined }, context?.signal)
    return envelope("git_merge", result)
  })
}

export const registerGitHierarchy = (
  service: ReturnType<typeof createHierarchicalGitExecutionService>,
  view: WorkspaceView,
  context?: ToolContext,
  hostKey = ""
): void =>
{
  declareGitCapabilities()
  bindGitHandlers(service, view, context, hostKey)
}


export const gitV2 = (view: WorkspaceView, options: Omit<GitServiceOptions, "view"> = {}): Tool => {
  const service = createHierarchicalGitExecutionService({ ...options, view })

  const runArrayArgs = async (args: string[], context?: ToolContext): Promise<ToolResult> => {
    if (args[0] === "git") args = args.slice(1)
    const allowedReadOnly = ["status", "log", "diff", "show", "branch", "remote", "rev-parse", "ls-files"]
    if (!allowedReadOnly.includes(args[0])) return jsonError("UNAUTHORIZED_SUBCOMMAND", `Git subcommand ${args[0] ?? "<missing>"} is not authorized`, "Send a read-only subcommand or use a registered Git method.")
    const refusal = await service.refuseBareArguments(args, context?.signal)
    if (refusal) return jsonError("UNAUTHORIZED_SUBCOMMAND", refusal, "Use only registered read-only Git subcommands.")
    const answer = await service.runGit(view.root, args, context?.signal)
    return answer.exitCode === 0
      ? success({ command: args.join(" "), stdout: answer.output }, `git \`${args.join(" ")}\``, answer.output)
      : { output: JSON.stringify({ ok: false, error: { code: "GIT_COMMAND_FAILED", message: "Git command failed", executed: true, exitCode: answer.exitCode, output: answer.output } }), summary: `git \`${args.join(" ")}\` · exit ${answer.exitCode}`, failed: true }
  }

  const invoke = async (raw: ToolArguments, context?: ToolContext): Promise<ToolResult> => {
    registerGitHierarchy(service, view, context, options.hostKey)
    const expression = firstText(raw, ["expression", "call", "invocation"])
    if (expression) {
      const chain = moriartyHierarchy.parseChain(expression)
      if (!chain) return jsonError("INVALID_INVOCATION", `Invalid hierarchical invocation: ${expression}`, "Use a registered dotted call such as git.status() or git.man().", false, `git · invalid invocation · ${expression}`)
      const result = await moriartyHierarchy.invokeChain(chain) as { ok?: boolean; error?: { code?: string; message?: string; recovery?: string; executed?: boolean }; result?: unknown }
      if (result?.ok === false)
        // The authoritative cause is preserved; only an invocation the parser could not read is a malformed one.
        return jsonError(result.error?.code ?? "EXECUTION_FAILED", result.error?.message ?? "The invocation did not complete", result.error?.recovery ?? "Use git.man() to inspect available contracts.", result.error?.executed === true, `${hierarchicalToolActivity("git", expression)} · ${result.error?.code ?? "EXECUTION_FAILED"} · ${result.error?.message ?? "The invocation did not complete"}`)
      const delivered = (result?.result ?? result) as Record<string, unknown>
      const kind = typeof delivered.kind === "string" ? delivered.kind : ""
      // What the call needs to proceed is delivered; the whole reading stays as the retained raw output.
      const sparse = sparseOf(kind, delivered)
      return success(sparse ?? delivered, hierarchicalToolActivity("git", expression), sparse === undefined ? undefined : delivered)
    }

    const arrayArgs = normalizeArrayArguments(raw.args)
    if (arrayArgs) return runArrayArgs(arrayArgs, context)

    const operation = firstText(raw, ["operation"])
    if (!operation) {
      const legacyArgs = typeof raw.args === "string" ? raw.args.trim() : undefined
      if (legacyArgs) return runArrayArgs(legacyArgs.replace(/^git\s+/, "").split(/\s+/), context)
      return jsonError("MISSING_ARGUMENT", "Git needs an operation or hierarchical invocation", "Use git.status(), git.inspect(), git.prepare_commit(), or an authorized read-only args array.")
    }

    if (operation === "man") {
      const result = moriartyHierarchy.man(firstText(raw, ["address"]) ?? "git")
      return success(result.result, `git · ${operation}`)
    }

    if (operation === "status") {
      const repository = firstText(raw, ["repository"])
      const result = await service.status(repository, context?.signal)
      if ("code" in result) return jsonError(result.code, result.summary, result.output)
      return success(result, "git · status", result)
    }

    if (operation === "inspect") {
      const paths = Array.isArray(raw.paths) ? raw.paths as unknown[] : undefined
      if (paths && !paths.every((entry) => typeof entry === "string")) return jsonError("INVALID_ARGUMENT", "paths must be an array of strings", "Send paths as [\"src/a.ts\"].")
      const result = await service.inspect((paths ?? []) as string[], firstText(raw, ["repository"]), context?.signal)
      if ("code" in result) return jsonError(result.code, result.summary, result.output)
      return success(result, `git · inspected ${result.changes.length} selected path${result.changes.length === 1 ? "" : "s"}`, result)
    }

    if (operation === "prepare_commit") {
      const paths = Array.isArray(raw.paths) ? raw.paths as unknown[] : []
      if (!paths.length || !paths.every((entry) => typeof entry === "string")) return jsonError("MISSING_ARGUMENT", "prepare_commit needs exact paths", "Send paths as [\"src/a.ts\", \"src/b.ts\"].")
      const prepared = await service.prepareCommit({ paths: paths as string[], repository: firstText(raw, ["repository"]), message: firstText(raw, ["message"]), explicitChoice: raw.explicitChoice === true }, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
      if ("code" in prepared) return jsonError(prepared.code, prepared.summary, prepared.output, prepared.executed === true)
      return success({ operationId: prepared.operationId, selectedFiles: prepared.selectedFiles, selectedDiffSha256: prepared.selectedDiffSha256, nextAction: "commit" }, `git · prepared ${prepared.selectedFiles.length} file${prepared.selectedFiles.length === 1 ? "" : "s"}`, prepared)
    }

    if (operation === "commit") {
      const operationId = firstText(raw, ["operationId"])
      if (!operationId) return jsonError("MISSING_ARGUMENT", "commit needs operationId", "Call git.prepare_commit() first and use the returned operationId.")
      const committed = await service.commit(operationId, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
      if ("code" in committed) return jsonError(committed.code, committed.summary, committed.output, committed.executed === true)
      const visible = committed.commit ? {
        operationId: committed.operationId,
        state: committed.state,
        sha: committed.commit.sha,
        files: committed.commit.files,
        message: committed.commit.message
      } : { operationId: committed.operationId, state: committed.state }
      return success(visible, committed.commit ? `git · committed ${committed.commit.files.length} file${committed.commit.files.length === 1 ? "" : "s"}` : `git · commit ${committed.state}`, committed)
    }

    if (operation === "push") {
      const call: GitPushCall = { repository: firstText(raw, ["repository"]), operationId: firstText(raw, ["operationId"]), remote: firstText(raw, ["remote"]), branch: firstText(raw, ["branch"]), commitSha: firstText(raw, ["commitSha"]), setUpstream: raw.setUpstream === true, force: raw.force === true }
      const pushed = await service.push(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
      if ("code" in pushed) return jsonError(pushed.code, pushed.summary, pushed.output, pushed.executed === true)
      return success(pushed, `git · push ${pushed.state}` , pushed)
    }

    if (operation === "create_branch" || operation === "switch_branch") {
      const branch = firstText(raw, ["branch"])
      if (!branch) return jsonError("MISSING_ARGUMENT", `${operation} needs branch`, "Send branch as a local branch name.")
      const changed = operation === "create_branch"
        ? await service.createBranch(branch, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
        : await service.switchBranch(branch, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
      if ("code" in changed) return jsonError(changed.code, changed.summary, changed.output, changed.executed === true)
      return success(changed, `git · ${operation} ${changed.branch}`, changed)
    }

    if (operation === "merge") {
      const call: GitMergeCall = { repository: firstText(raw, ["repository"]), branch: firstText(raw, ["branch"]), remoteBranch: firstText(raw, ["remoteBranch"]), message: firstText(raw, ["message"]), paths: Array.isArray(raw.paths) ? raw.paths as string[] : undefined, noFastForward: raw.noFastForward === true, onlyFastForward: raw.onlyFastForward === true }
      if (operation === "merge" && !call.branch && !call.remoteBranch) return jsonError("MISSING_ARGUMENT", "merge needs a branch", "Send branch as a local branch name, or remoteBranch as a remote-tracking ref such as origin/feature/example.")
      const merged = await service.merge(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
      if ("code" in merged) return jsonError(merged.code, merged.summary, merged.output, merged.executed === true)
      return success(merged, `git · ${operation} ${merged.outcome}`, merged)
    }

    return jsonError("UNKNOWN_METHOD", `Unknown Git method ${operation}`, "Use git.man() to list registered Git methods.")
  }

  return {
    ...toolInstructionCatalog.lookupRequired("git"),
    name: "git",
    description: "Invoke registered Moriarty Git capabilities using hierarchical dotted invocations such as git.status(), git.fetch(origin,prune=true), git.merge(), git.merge.continue(), git.merge.abort(), and git.merge.status().",
    guidance: "Use git.man() and dotted method calls. One expression is one registered invocation or compatible result chain. Mutating methods require independent authorization.",
    parameters: [
      { name: "expression", description: "A safe dotted hierarchical invocation, for example git.status() or git.prepare_commit(\"src/a.ts\").", type: "string", optional: true },
      { name: "operation", description: "Optional structured typed-operation compatibility form.", type: "string", optional: true },
      { name: "args", description: "Optional structured read-only Git argument array.", type: "array", optional: true }
    ],
    schema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "A safe registered dotted invocation expression." },
        operation: { type: "string", description: "Optional typed operation compatibility form." },
        args: { type: "array", items: { type: "string" }, description: "Optional structured read-only Git argument array." }
      }
    },
    readOnly: true,
    ownContract: true,
    readOnlyFor: gitCallIsReadOnly,
    run: invoke
  }
}
