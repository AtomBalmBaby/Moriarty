import fs from "fs"
import path from "path"

import { moriartyHierarchy } from "../hierarchical/registry"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import type { ToolArguments } from "../tools/arguments"
import type { WorkspaceView } from "../tools/view"
import { toolInstructionCatalog } from "../tools/tool-instructions"

import { createGitExecutionService, gitCallIsReadOnly, type GitPushCall, type GitServiceOptions } from "./service"

const registered = { value: false }

const firstText = (args: ToolArguments, names: string[]): string | undefined => {
  for (const name of names) {
    const value = args[name]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

const normalizeArrayArguments = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value as string[] : undefined

const jsonError = (code: string, message: string, recovery: string): ToolResult => ({
  output: JSON.stringify({ ok: false, error: { code, message, recovery, executed: false } }),
  summary: `git · ${message}`,
  failed: true,
  error: { code: "invalid_argument_type", message, executed: false, recovery }
})

const success = (result: unknown, summary: string, raw?: unknown): ToolResult => ({
  output: JSON.stringify({ ok: true, result }),
  summary,
  ...(raw === undefined ? {} : { rawOutput: typeof raw === "string" ? raw : JSON.stringify(raw) })
})

const registerGitHierarchy = (): void => {
  if (registered.value) return
  const vocabulary = moriartyHierarchy
  vocabulary.registerParameter({ name: "path", type: "string", description: "A workspace-relative repository path or selected file path.", units: "path", constraints: "Relative to the workspace unless a full repository-relative path is explicitly documented." })
  vocabulary.registerParameter({ name: "paths", type: "array", description: "The exact repository-relative paths selected for one operation.", constraints: "An array of strings; no implicit whole-tree selection." })
  vocabulary.registerParameter({ name: "pattern", type: "string", description: "A literal or supported regular-expression search pattern." })
  vocabulary.registerParameter({ name: "operationId", type: "string", description: "The identifier returned when a commit or transaction was prepared." })
  vocabulary.registerParameter({ name: "repository", type: "string", description: "An optional repository name or path." })
  vocabulary.registerParameter({ name: "message", type: "string", description: "The commit message text." })
  vocabulary.registerParameter({ name: "branch", type: "string", description: "A local branch name." })
  vocabulary.registerParameter({ name: "remote", type: "string", description: "A configured Git remote name." })
  vocabulary.registerParameter({ name: "commitSha", type: "string", description: "A commit object identity." })
  vocabulary.registerParameter({ name: "expression", type: "string", description: "A safe JavaScript-like hierarchical invocation expression." })
  vocabulary.registerNamespace({
    name: "git",
    purpose: "Repository inspection and Moriarty-authorized Git mutations.",
    manual: "Use git.status(), git.inspect(), git.prepare_commit(), git.commit(), git.push(), git.create_branch(), or git.switch_branch(). Call git.query(), git.grep(), and git.man() for discovery.",
    methods: [
      { name: "status", purpose: "Read repository status.", parameters: [{ name: "repository", optional: true }], resultType: "git_status", manual: "Returns staged, unstaged, untracked paths and repository state." },
      { name: "inspect", purpose: "Inspect selected repository paths.", parameters: [{ name: "paths", optional: true, type: "array" }], resultType: "git_inspect", manual: "Inspect only the named paths; omit paths for a concise repository summary." },
      { name: "prepare_commit", purpose: "Prepare an isolated commit transaction.", parameters: [{ name: "paths", optional: false, type: "array" }, { name: "message", optional: true, type: "string" }], resultType: "git_commit_prepared", manual: "Names exact paths. Returns operationId and no unrelated index inventory." },
      { name: "commit", purpose: "Execute an authorized prepared commit.", parameters: [{ name: "operationId", optional: false, type: "string" }], resultType: "git_commit", manual: "Uses the operationId from git.prepare_commit(). Authorization is revalidated at execution." },
      { name: "push", purpose: "Publish a prepared or existing commit.", parameters: [{ name: "operationId", optional: true, type: "string" }, { name: "remote", optional: true, type: "string" }, { name: "branch", optional: true, type: "string" }], resultType: "git_push", manual: "A push never creates or substitutes a commit." },
      { name: "create_branch", purpose: "Create a local branch.", parameters: [{ name: "branch", optional: false, type: "string" }], resultType: "git_branch_created", manual: "Creates a local branch from the current HEAD." },
      { name: "switch_branch", purpose: "Switch the local branch.", parameters: [{ name: "branch", optional: false, type: "string" }], resultType: "git_branch_switched", manual: "Switches only to an existing or already created local branch." },
      { name: "query", purpose: "Discover Git contracts.", parameters: [{ name: "pattern", optional: true, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "Lists matching Git capabilities. git.query()." },
      { name: "grep", purpose: "Search Git contracts.", parameters: [{ name: "pattern", optional: false, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "Searches names and manuals. git.grep(\"commit\")." },
      { name: "man", purpose: "Retrieve a Git contract manual.", parameters: [{ name: "operationId", optional: true, type: "string" }], resultType: "hierarchical_manual", manual: "Use git.man() or git.commit.man()." }
    ]
  })
  registered.value = true
}

export const gitV2 = (view: WorkspaceView, options: Omit<GitServiceOptions, "view"> = {}): Tool => {
  registerGitHierarchy()
  const service = createGitExecutionService({ ...options, view })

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

    const expression = firstText(raw, ["expression", "call", "invocation"])
    if (expression) {
      const chain = /^\s*git\.([A-Za-z_$][\w$]*)\s*\(([^]*)\)(?:\.grep\((.*)\))?;?\s*$/.exec(expression)
      if (!chain) return jsonError("INVALID_INVOCATION", "Invalid hierarchical Git invocation", "Use git.status(), git.inspect(), git.prepare_commit(), git.commit(), or git.grep(\"text\").")
      const method = chain[1]
      let args: Record<string, unknown> = {}
      const body = chain[2].trim()
      if (body) {
        try {
          const jsonLike = body.replace(/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g, '$1"$2"$3')
          const parsed = JSON.parse(jsonLike.startsWith("{") ? jsonLike : JSON.stringify(JSON.parse(jsonLike)))
          args = typeof parsed === "string" ? { pattern: parsed } : parsed as Record<string, unknown>
        } catch {
          try {
            args = JSON.parse(body.startsWith("{") ? body : JSON.stringify(body)) as Record<string, unknown>
          } catch {
            return jsonError("INVALID_ARGUMENT", "Could not parse hierarchical arguments", "Send a JSON object or a JSON string argument.")
          }
        }
      }
      raw = { ...raw, ...args, operation: method === "prepare_commit" ? "prepare_commit" : method === "create_branch" ? "create_branch" : method === "switch_branch" ? "switch_branch" : method }
    }

    const arrayArgs = normalizeArrayArguments(raw.args)
    if (arrayArgs) return runArrayArgs(arrayArgs, context)

    const operation = firstText(raw, ["operation"])
    if (!operation) {
      const legacyArgs = typeof raw.args === "string" ? raw.args.trim() : undefined
      if (legacyArgs) return runArrayArgs(legacyArgs.replace(/^git\s+/, "").split(/\s+/), context)
      return jsonError("MISSING_ARGUMENT", "Git needs an operation or hierarchical invocation", "Use git.status(), git.inspect(), git.prepare_commit(), or an authorized read-only args array.")
    }

    if (operation === "query" || operation === "grep" || operation === "man") {
      const pattern = firstText(raw, ["pattern", "query"])
      const result = operation === "query" ? moriartyHierarchy.query("git", pattern)
        : operation === "grep" ? moriartyHierarchy.grep("git", pattern ?? "")
          : moriartyHierarchy.man(firstText(raw, ["address"]) ?? "git")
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
      if ("code" in prepared) return jsonError(prepared.code, prepared.summary, prepared.output)
      return success({ operationId: prepared.operationId, selectedFiles: prepared.selectedFiles, selectedDiffSha256: prepared.selectedDiffSha256, nextAction: "commit" }, `git · prepared ${prepared.selectedFiles.length} file${prepared.selectedFiles.length === 1 ? "" : "s"}`, prepared)
    }

    if (operation === "commit") {
      const operationId = firstText(raw, ["operationId"])
      if (!operationId) return jsonError("MISSING_ARGUMENT", "commit needs operationId", "Call git.prepare_commit() first and use the returned operationId.")
      const committed = await service.commit(operationId, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
      if ("code" in committed) return jsonError(committed.code, committed.summary, committed.output)
      if (committed.state === "succeeded" || committed.state === "uncertain") {
        const gitDirAnswer = await service.resolveRepository(view.root, context?.signal)
        if (!("code" in gitDirAnswer)) {
          const mergeHead = path.join(gitDirAnswer.gitDir, "MERGE_HEAD")
          if (committed.commit?.sha && fs.existsSync(mergeHead)) {
            fs.unlinkSync(mergeHead)
            for (const name of ["MERGE_MSG", "MERGE_MODE"]) {
              const file = path.join(gitDirAnswer.gitDir, name)
              if (fs.existsSync(file)) fs.unlinkSync(file)
            }
          }
        }
      }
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
      if ("code" in pushed) return jsonError(pushed.code, pushed.summary, pushed.output)
      return success(pushed, `git · push ${pushed.state}` , pushed)
    }

    if (operation === "create_branch" || operation === "switch_branch") {
      const branch = firstText(raw, ["branch"])
      if (!branch) return jsonError("MISSING_ARGUMENT", `${operation} needs branch`, "Send branch as a local branch name.")
      const changed = operation === "create_branch"
        ? await service.createBranch(branch, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
        : await service.switchBranch(branch, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
      if ("code" in changed) return jsonError(changed.code, changed.summary, changed.output)
      return success(changed, `git · ${operation} ${changed.branch}`, changed)
    }

    return jsonError("UNKNOWN_METHOD", `Unknown Git method ${operation}`, "Use git.query(), git.status(), git.inspect(), git.prepare_commit(), git.commit(), git.push(), or git.man().")
  }

  return {
    ...toolInstructionCatalog.lookupRequired("git"),
    name: "git",
    readOnly: true,
    readOnlyFor: gitCallIsReadOnly,
    run: invoke
  }
}
