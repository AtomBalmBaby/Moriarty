import { moriartyHierarchy } from "../hierarchical/registry"
import { registerUniversalParameterVocabulary } from "../hierarchical/vocabulary"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import type { ToolArguments, ToolErrorCode } from "../tools/arguments"
import type { WorkspaceView } from "../tools/view"
import { toolInstructionCatalog } from "../tools/tool-instructions"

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

const jsonError = (code: string, message: string, recovery: string, executed = false): ToolResult => ({
  output: JSON.stringify({ ok: false, error: { code, message, recovery, executed } }),
  summary: `git · ${message}`,
  failed: true,
  error: { code: hostCodeOf(code), message, executed, recovery }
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

const registerGitHierarchy = (service: ReturnType<typeof createHierarchicalGitExecutionService>, context?: ToolContext): void => {
  const vocabulary = moriartyHierarchy
  registerUniversalParameterVocabulary(vocabulary)
  vocabulary.registerParameter({ name: "address", type: "string", description: "A dotted address selecting a namespace or method contract for discovery.", units: "address", constraints: "A dotted name such as git or git.commit; empty names the root." })
  vocabulary.registerParameter({ name: "operationId", type: "string", description: "The identifier returned when a commit or transaction was prepared." })
  vocabulary.registerParameter({ name: "repository", type: "string", description: "An optional repository name or path." })
  vocabulary.registerParameter({ name: "message", type: "string", description: "The commit message text." })
  vocabulary.registerParameter({ name: "branch", type: "string", description: "A local branch name." })
  vocabulary.registerParameter({ name: "remote", type: "string", description: "A configured Git remote name." })
  vocabulary.registerParameter({ name: "commitSha", type: "string", description: "A commit object identity." })
  vocabulary.registerParameter({ name: "expression", type: "string", description: "A safe JavaScript-like hierarchical invocation expression." })
  vocabulary.registerParameter({ name: "explicitChoice", type: "boolean", description: "An explicit authorship choice for the exact named paths: the named scope is committed as the operator stated it, and the recorded ownership is retained for inspection rather than used to override that stated scope." })
  vocabulary.registerParameter({ name: "noFastForward", type: "boolean", description: "Ask for a merge commit even where a fast-forward is possible. Absent means the merge takes a fast-forward when one is possible.", constraints: "A plain boolean; never combined with `onlyFastForward` in one call." })
  vocabulary.registerParameter({ name: "onlyFastForward", type: "boolean", description: "Refuse to merge unless a fast-forward is possible. Absent means a merge commit may be made when the merge needs one.", constraints: "A plain boolean; never combined with `noFastForward` in one call." })
  vocabulary.registerParameter({ name: "remoteBranch", type: "string", description: "A remote-tracking branch reference: the remote and the branch it holds, such as origin/feature/example. Distinct from `branch`, which names a local branch.", constraints: "A plain string naming one ref; never combined with `branch` in one call." })
  vocabulary.registerNamespace({
    name: "git",
    purpose: "Repository inspection and Moriarty-authorized Git mutations.",
    manual: "Use git.status(), git.inspect(), git.prepare_commit(), git.commit(), git.push(), git.merge(), git.merge_continue(), git.merge_abort(), git.create_branch(), or git.switch_branch(). Call git.query(), git.grep(), and git.man() for discovery.",
    methods: [
      { name: "status", purpose: "Read repository status.", parameters: [{ name: "repository", optional: true }], resultType: "git_status", manual: "Returns staged, unstaged, untracked paths and repository state." },
      { name: "inspect", purpose: "Inspect selected repository paths.", parameters: [{ name: "paths", optional: true, type: "array" }], resultType: "git_inspect", manual: "Inspect only the named paths; omit paths for a concise repository summary." },
      { name: "prepare_commit", purpose: "Prepare an isolated commit transaction.", parameters: [{ name: "paths", optional: false, type: "array" }, { name: "message", optional: true, type: "string" }, { name: "explicitChoice", optional: true, type: "boolean" }], resultType: "git_commit_prepared", manual: "Names exact paths. Returns operationId and no unrelated index inventory. explicitChoice states an explicit authorship choice for exactly those paths." },
      { name: "commit", purpose: "Execute an authorized prepared commit.", parameters: [{ name: "operationId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "git_commit", manual: "Uses the operationId from git.prepare_commit(). Authorization is revalidated at execution. git.commit(\"<operationId>\") names it directly." },
      { name: "push", purpose: "Publish a prepared or existing commit.", parameters: [{ name: "operationId", optional: true, type: "string" }, { name: "remote", optional: true, type: "string" }, { name: "branch", optional: true, type: "string" }], resultType: "git_push", manual: "A push never creates or substitutes a commit." },
      { name: "create_branch", purpose: "Create a local branch.", parameters: [{ name: "branch", optional: false, type: "string" }], resultType: "git_branch_created", manual: "Creates a local branch from the current HEAD." },
      { name: "switch_branch", purpose: "Switch the local branch.", parameters: [{ name: "branch", optional: false, type: "string" }], resultType: "git_branch_switched", manual: "Switches only to an existing or already created local branch." },
      { name: "merge", purpose: "Merge a branch into the checked-out branch.", parameters: [{ name: "branch", optional: true, type: "string", shorthandIndex: 0 }, { name: "remoteBranch", optional: true, type: "string" }, { name: "repository", optional: true }, { name: "message", optional: true, type: "string" }, { name: "noFastForward", optional: true, type: "boolean" }, { name: "onlyFastForward", optional: true, type: "boolean" }], resultType: "git_merge", manual: "Merges the named branch into the checked-out branch, naming exactly one of `branch` (a local branch) or `remoteBranch` (a remote-tracking ref such as origin/feature/example). A conflict is what the merge came to: the reading reports the unsettled paths, their kinds, and the continuation operations. Unrelated working-tree work is never stashed or discarded. git.merge(\"feature/example\") names the branch directly." },
      { name: "merge_continue", purpose: "Complete a merge after its conflicts were settled.", parameters: [{ name: "repository", optional: true }, { name: "paths", optional: true, type: "array" }, { name: "message", optional: true, type: "string" }], resultType: "git_merge", manual: "Finishes a merge git left in progress, recording its message when the call states one. Paths the call names are its explicit selection of unsettled conflict paths: each named path is marked resolved natively and settled without shell git. git.merge_continue({\"paths\":[\"src/example.ts\"],\"message\":\"merge settled\"}) settles the named path and completes the merge. Nothing is committed while a path is still unsettled." },
      { name: "merge_abort", purpose: "End a merge git left in progress.", parameters: [{ name: "repository", optional: true }], resultType: "git_merge", manual: "Restores the state the repository held before the merge started. Nothing is committed." },
      { name: "query", purpose: "Discover Git contracts.", parameters: [{ name: "pattern", optional: true, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "Lists matching Git capabilities. git.query()." },
      { name: "grep", purpose: "Search Git contracts.", parameters: [{ name: "pattern", optional: false, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "Searches names and manuals. git.grep(\"commit\")." },
      { name: "man", purpose: "Retrieve a Git contract manual.", parameters: [{ name: "address", optional: true, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_manual", manual: "Use git.man() or git.commit.man()." }
    ]
  }, {
    status: async (args) => { const result = await service.status(typeof args.repository === "string" ? args.repository : undefined, context?.signal); return envelope("git_status", result) },
    inspect: async (args) => { const paths = Array.isArray(args.paths) ? args.paths as string[] : []; const result = await service.inspect(paths, typeof args.repository === "string" ? args.repository : undefined, context?.signal); return envelope("git_inspect", result) },
    prepare_commit: async (args) => { const paths = Array.isArray(args.paths) ? args.paths as string[] : []; const result = await service.prepareCommit({ paths, repository: typeof args.repository === "string" ? args.repository : undefined, message: typeof args.message === "string" ? args.message : undefined, explicitChoice: args.explicitChoice === true }, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_commit_prepared", result) },
    commit: async (args) => { const operationId = typeof args.operationId === "string" ? args.operationId : ""; const result = await service.commit(operationId, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_commit", result) },
    push: async (args) => { const call: GitPushCall = { repository: typeof args.repository === "string" ? args.repository : undefined, operationId: typeof args.operationId === "string" ? args.operationId : undefined, remote: typeof args.remote === "string" ? args.remote : undefined, branch: typeof args.branch === "string" ? args.branch : undefined, commitSha: typeof args.commitSha === "string" ? args.commitSha : undefined }; const result = await service.push(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_push", result) },
    create_branch: async (args) => { const result = await service.createBranch(String(args.branch ?? ""), context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_branch_created", result) },
    switch_branch: async (args) => { const result = await service.switchBranch(String(args.branch ?? ""), context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_branch_switched", result) },
    merge: async (args) => { const call: GitMergeCall = { repository: typeof args.repository === "string" ? args.repository : undefined, branch: typeof args.branch === "string" ? args.branch : undefined, remoteBranch: typeof args.remoteBranch === "string" ? args.remoteBranch : undefined, message: typeof args.message === "string" ? args.message : undefined, noFastForward: args.noFastForward === true, onlyFastForward: args.onlyFastForward === true }; const result = await service.merge(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_merge", result) },
    merge_continue: async (args) => { const call: GitMergeCall = { repository: typeof args.repository === "string" ? args.repository : undefined, paths: Array.isArray(args.paths) ? args.paths as string[] : undefined, message: typeof args.message === "string" ? args.message : undefined }; const result = await service.mergeContinue(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_merge", result) },
    merge_abort: async (args) => { const call: GitMergeCall = { repository: typeof args.repository === "string" ? args.repository : undefined }; const result = await service.mergeAbort(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal); return envelope("git_merge", result) },
    query: async (args) => moriartyHierarchy.query("git", typeof args.pattern === "string" ? args.pattern : undefined),
    grep: async (args) => moriartyHierarchy.grep("git", typeof args.pattern === "string" ? args.pattern : ""),
    man: async (args) => moriartyHierarchy.man(typeof args.address === "string" ? args.address : "git")
  })
  vocabulary.registerResult({ type: "git_status", fields: ["branch", "changed", "untracked"], operations: ["query", "grep", "man"], manual: "Repository status result." })
  vocabulary.registerResult({ type: "git_commit", fields: ["operationId", "state", "commit", "omittedFiles"], operations: ["query", "grep", "man"], manual: "Commit result with exact committed and omitted inventories." })
  vocabulary.registerResult({ type: "hierarchical_discovery", fields: ["scope", "namespaces"], operations: ["grep", "man", "query"], manual: "Discovery result." })
  vocabulary.registerResult({ type: "hierarchical_manual", fields: ["found", "namespace", "method"], operations: ["query", "grep", "man"], manual: "Contract manual result." })
  vocabulary.registerResult({ type: "git_merge", fields: ["outcome", "sourceBranch", "destinationBranch", "previousHead", "head", "mergeCommit", "inProgress", "conflicts", "continuation"], operations: ["query", "grep", "man"], manual: "Merge result: the outcome, what HEAD held before and holds now, and whether the merge is still in progress." })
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
    registerGitHierarchy(service, context)
    const expression = firstText(raw, ["expression", "call", "invocation"])
    if (expression) {
      const chain = moriartyHierarchy.parseChain(expression)
      if (!chain) return jsonError("INVALID_INVOCATION", "Invalid hierarchical invocation", "Use a registered dotted call such as git.status() or git.grep(\"text\").")
      const result = await moriartyHierarchy.invokeChain(chain) as { ok?: boolean; error?: { code?: string; message?: string; recovery?: string; executed?: boolean }; result?: unknown }
      if (result?.ok === false)
        // The authoritative cause is preserved; only an invocation the parser could not read is a malformed one.
        return jsonError(result.error?.code ?? "EXECUTION_FAILED", result.error?.message ?? "The invocation did not complete", result.error?.recovery ?? "Use git.query() or git.man() to inspect available contracts.", result.error?.executed === true)
      const delivered = (result?.result ?? result) as Record<string, unknown>
      const kind = typeof delivered.kind === "string" ? delivered.kind : ""
      // What the call needs to proceed is delivered; the whole reading stays as the retained raw output.
      const sparse = sparseOf(kind, delivered)
      return success(sparse ?? delivered, "git · hierarchical invocation", sparse === undefined ? undefined : delivered)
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

    if (operation === "merge" || operation === "merge_continue" || operation === "merge_abort") {
      const call: GitMergeCall = { repository: firstText(raw, ["repository"]), branch: firstText(raw, ["branch"]), remoteBranch: firstText(raw, ["remoteBranch"]), message: firstText(raw, ["message"]), paths: Array.isArray(raw.paths) ? raw.paths as string[] : undefined, noFastForward: raw.noFastForward === true, onlyFastForward: raw.onlyFastForward === true }
      if (operation === "merge" && !call.branch && !call.remoteBranch) return jsonError("MISSING_ARGUMENT", "merge needs a branch", "Send branch as a local branch name, or remoteBranch as a remote-tracking ref such as origin/feature/example.")
      const merged = operation === "merge"
        ? await service.merge(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
        : operation === "merge_continue"
          ? await service.mergeContinue(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
          : await service.mergeAbort(call, context?.write, { invocationId: context?.diagnostic?.requestId, executionId: context?.diagnostic?.operationId }, context?.signal)
      if ("code" in merged) return jsonError(merged.code, merged.summary, merged.output, merged.executed === true)
      return success(merged, `git · ${operation} ${merged.outcome}`, merged)
    }

    return jsonError("UNKNOWN_METHOD", `Unknown Git method ${operation}`, "Use git.query(), git.status(), git.inspect(), git.prepare_commit(), git.commit(), git.push(), git.merge(), git.merge_continue(), git.merge_abort(), or git.man().")
  }

  return {
    ...toolInstructionCatalog.lookupRequired("git"),
    name: "git",
    description: "Invoke registered Moriarty Git capabilities using JSON-compatible hierarchical expressions. Use git.query(), git.grep(), git.man(), or dotted methods such as git.status() and git.prepare_commit({\"paths\":[\"src/a.ts\"]}).",
    guidance: "Use git.query(), git.grep(), git.man() and dotted method calls. One expression is one registered invocation or compatible result chain. Mutating methods require independent authorization.",
    parameters: [
      { name: "expression", description: "A safe dotted hierarchical invocation, for example git.status() or git.prepare_commit({\"paths\":[\"src/a.ts\"]}).", type: "string", optional: true },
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
