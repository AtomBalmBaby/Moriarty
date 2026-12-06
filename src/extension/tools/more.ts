/**
 * The tools beyond reading and editing: finding files by name, read-only
 * git, and what the editor knows (errors, references, definitions,
 * renames, what the user has open), plus deleting and moving files.
 *
 * Git and file finding are plain Node. The editor's knowledge comes
 * through an `EditorSink` the extension provides, so these tools are
 * offered only where there is an editor to ask. What the editor reports
 * is held to the same rules as everything else: a place outside the
 * workspace, or in a file `.gitignore` ignores, is named but never read.
 */
import fs from "fs"
import path from "path"

import { GitRefusal, refuse } from "../git/baseline"
import {
  createGitExecutionService,
  cutToLine,
  GIT_OPERATIONS,
  GitBranchReading,
  GitCallInfo,
  gitCallIsReadOnly,
  GitInspectReading,
  GitOperation,
  GitPushCall,
  GitServiceOptions,
  GitStagingCall,
  GitStatusReading,
  MAX_GIT_OUTPUT,
  RUN_GIT_OPERATIONS,
  toolCodeOfGitRefusal
} from "../git/service"
import { GitCommitReading, GitPreparedReading, GitPushReading, GitRecoveredReading, GitRunRefusal } from "../git/transaction"
import { claimGitRequests, gitRequestsForCall } from "../tools/operation-authorization"

import type { AccessPreflight, AccessTarget } from "./access-preflight"
import { argumentFailure, type ArgumentReader, argumentReader, jsonType, type ToolArguments } from "./arguments"
import {
  gitNamedPaths,
  globToRegExp,
  indexChangeNote,
  locateSymbol,
  readOnlyGitArgs,
  withoutHiddenDiffs,
  withoutHiddenLines
} from "./helpers"
import type { OperationAuthorization } from "./operation-authorization"
import { clip, linesOf, plural, ToolInputError, WorkspaceView } from "./view"
import type { EditOutcome, Tool, ToolContext, ToolResult, WorkspaceSearchProvider } from "./workspace"

const MAX_FOUND_FILES = 100
const MAX_LOCATIONS = 50
/** How many of a rename's files the tool lists with their hash. */
const MAX_RENAME_HASH_LINES = 20

/** A place in a file, as the editor reports it. `line` is 1-based. */
export interface EditorLocation {
  file: string
  line: number
}

export interface EditorDiagnostic extends EditorLocation {
  severity: "error" | "warning" | "info"
  message: string
  source?: string
}

export interface EditorContextView {
  activeFile?: string
  /** 1-based. */
  cursorLine?: number
  selection?: { startLine: number; endLine: number; text: string }
  openFiles: string[]
}

/**
 * What the extension answers from VS Code and its language servers.
 * Positions are 0-based here, as the editor takes them.
 */
export interface EditorSink {
  diagnostics(file?: string): Promise<EditorDiagnostic[]>
  references(file: string, line: number, character: number): Promise<EditorLocation[]>
  definition(file: string, line: number, character: number): Promise<EditorLocation[]>
  /**
   * Rename everywhere the language server knows of; applied or put to the user as the edit mode says.
   * Before anything changes, `authorizeOutside` is asked about the affected files outside the workspace; a message back refuses the whole rename.
   * Once the change was attempted, every file it reached is caught up with the index; `fileHashes` is the whole-file hash of each, keyed by the same paths as `files`.
   */
  rename(file: string, line: number, character: number, newName: string, authorizeOutside?: (files: string[]) => Promise<string | undefined>): Promise<EditOutcome & { files?: string[]; fileHashes?: Record<string, string> }>
  context(): Promise<EditorContextView>
}

/** Deleting and moving files, applied or put to the user as the edit mode says. */
export interface FileOpsSink {
  remove(file: string, write?: OperationAuthorization): Promise<EditOutcome>
  move(from: string, to: string, write?: OperationAuthorization): Promise<EditOutcome>
}

// The words in a glob, for looking around when it matches nothing:
// "src/**" + "/*adapter*.ts" gives "adapter".
const globWords = (glob: string) =>
  [...new Set(glob.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? [])].filter(
    (word) => !["src", "test", "tests", "index"].includes(word)
  )

export const findFiles = (view: WorkspaceView, search?: WorkspaceSearchProvider): Tool => ({
  name: "find_files",
  readOnly: true,
  description:
    "Find files and folders by path or glob. In automatic mode, a plain-text query with no path match may also find source symbols or content; that fallback is labeled. Use mode=path to keep the search filename-only.",
  parameters: [{ name: "pattern", description: "A filename or path glob, or a plain-text discovery query." }, { name: "mode", description: "auto (default) or path to disable symbol/content fallback.", optional: true }],
  async run(raw) {
    const a = argumentReader("find_files", raw)
    const pattern = a.text("pattern")
    const mode = a.text("mode")
    const glob = pattern?.trim().replace(/\/+$/, "")
    if (!glob) throw new ToolInputError("find_files needs a pattern.")
    const regex = globToRegExp(glob)
    const files = (await view.allFiles()).map((file) => view.relative(file)).filter((rel) => regex.test(rel))
    const dirs = (await view.allDirs()).map((dir) => view.relative(dir))
    const matches = [...dirs.filter((rel) => regex.test(rel)).map((rel) => `${rel}/`), ...files].sort()
    const shown = matches.slice(0, MAX_FOUND_FILES)
    if (!shown.length) {
      const plainText = !glob.includes("/") && !/[/*?{}[\]]/.test(glob) && !/\.[a-z0-9]{1,10}$/i.test(glob)
      if (search && mode !== "path" && plainText) {
        const fallback = await search.search({ query: glob, mode: "auto", limit: MAX_FOUND_FILES }, view.root)
        if (fallback.results.length) {
          const entries = fallback.results.map((hit) => hit.category + ": " + hit.path + (hit.line ? ":" + hit.line + (hit.column ? ":" + hit.column : "") : "") + " [" + hit.source + "]" + (hit.symbol ? " " + (hit.kind ?? "symbol") + " " + hit.symbol : "") + " — " + hit.preview)
          return { output: "No file path matched. Automatic symbol/content fallback (discovery only):\n" + entries.join("\n"), summary: "searched symbols and source for '" + glob + "' · " + plural(fallback.total, "match") }
        }
      }
      // A dead end costs a step; a folder with the same word in its name is usually where to look.
      const words = globWords(glob)
      const near = dirs
        .filter((rel) => words.some((word) => (rel.split("/").pop() ?? "").toLowerCase().includes(word)))
        .slice(0, 5)
      return {
        output: near.length ? `No files match. Folders with a similar name: ${near.map((rel) => `${rel}/`).join(", ")}` : "No files match.",
        summary: `found files \`${glob}\` · none`
      }
    }
    return {
      output: shown.join("\n") + (matches.length > shown.length ? `\n… ${matches.length - shown.length} more; narrow the pattern` : ""),
      summary: `found files \`${glob}\` · ${plural(files.length, "file")}${matches.length > files.length ? `, ${plural(matches.length - files.length, "folder")}` : ""}`
    }
  }
})

/** Whether `root` is in a git working tree: a `.git` in it or in a folder above. */
export const insideGitRepository = (root: string): boolean => {
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return true
    if (path.dirname(dir) === dir) return false
  }
}

/**
 * The existing read-only `git` tool, extended on the same name. Legacy `args` answers exactly as it did -
 * the same allowlist, the same path rules, the same capped output - while operation "status" and operation
 * "inspect" run through the shared Git service. The two forms are mutually exclusive, and the read-only
 * classification is per call: an operation that would change the repository is named here but not run,
 * because commit, push and recovery belong to the stages that own staging and the transaction. One tool
 * name stays in the inventory.
 */
export const git = (view: WorkspaceView, options: Omit<GitServiceOptions, "view"> = {}): Tool => {
  const service = createGitExecutionService({ ...options, view })

  /** A refusal as §14 shapes it: what was asked for, that nothing ran, and what the call can do instead. */
  const refused = (refusal: GitRefusal | GitRunRefusal, operation: string): ToolResult => {
    const shared = toolCodeOfGitRefusal(refusal.code)
    return {
      output: JSON.stringify({ ok: false, error: { code: refusal.code, executed: refusal.executed, message: refusal.summary, recovery: refusal.output } }),
      summary: `git \`${operation}\` · ${refusal.summary}`,
      failed: true,
      ...(shared === undefined ? {} : { error: argumentFailure(shared, `${shared}: ${refusal.summary}`, { recovery: refusal.output }) })
    }
  }

  const summaryOf = (reading: GitStatusReading | GitInspectReading): string => {
    if (reading.kind === "git_status")
      return `git \`status\` · ${plural(reading.staged.length, "staged file", "staged files")}, ${plural(reading.unstaged.length, "unstaged file", "unstaged files")}, ${plural(reading.untracked.length, "untracked file")}` + (reading.leftOut ? `; ${plural(reading.leftOut, "file")} left out` : "")
    return `git \`inspect\` · ${plural(reading.changes.length, "path")}` + (reading.clipped ? `, ${reading.clipped} characters kept for the recorded raw output` : "") + (reading.leftOut ? `; ${plural(reading.leftOut, "file")} left out` : "")
  }

  /** The structured reading as the model sees it: compact, with the whole bounded text left to the recorded raw output. */
  const shaped = (reading: GitStatusReading | GitInspectReading, raw: ToolArguments): ToolResult => {
    const fields = reading as GitInspectReading & { retained?: string }
    const { retained, kind, ...visible } = fields
    const observationId = options.observations?.({ name: "git", args: raw })
    return {
      output: JSON.stringify({ kind, ...(observationId === undefined ? {} : { observationId }), ...visible }),
      summary: summaryOf(reading),
      ...(retained === undefined ? {} : { rawOutput: retained })
    }
  }
  /** The reading a Stage 4 operation answers with, in the shape §7.3 gives it. */
  const shapedStage4 = (reading: GitPreparedReading | GitCommitReading | GitPushReading | GitRecoveredReading | GitBranchReading, raw: ToolArguments, operation: string): ToolResult => {
    const observationId = options.observations?.({ name: "git", args: raw })
    /* The send a commit call decided, when the settings decided one: named as its own operation, so a refusal says what it refused and the commit stays as it was. */
    const publish = reading.kind === "git_commit" ? (reading as GitCommitReading).publish : undefined
    const publishNote = publish === undefined ? "" : `, and its own send ${(publish as GitPushReading).state ?? (publish as { code?: string }).code}`
    const summary = reading.kind === "git_commit_prepared"
      ? `git \`${operation}\` · ${plural(reading.selectedFiles.length, "file", "files")} staged in the private copy`
      : reading.kind === "git_commit"
        ? `git \`${operation}\` · ${reading.state}${reading.duplicate ? ", answered from the state it already had" : ""}${publishNote}`
      : reading.kind === "git_push"
        ? `git \`${operation}\` · ${reading.state} on ${reading.remote}/${reading.branch}${reading.duplicate ? ", answered from the state it already had" : ""}`
        : reading.kind === "git_branch_created" || reading.kind === "git_branch_switched"
          ? `git \`${operation}\` · ${reading.branch}`
          : `git \`${operation}\` · ${(reading as GitRecoveredReading).state}`
    const selected = reading.kind === "git_commit_prepared" ? reading.selectedFiles.slice(0, 20) : undefined
    const visible: Record<string, unknown> = reading.kind === "git_commit_prepared"
      ? {
          operationId: reading.operationId,
          selectedFiles: selected,
          ...(reading.selectedFiles.length > selected!.length ? { omittedFiles: reading.selectedFiles.length - selected!.length } : {}),
          entries: (reading.entries ?? []).slice(0, 20),
          ...((reading.entries?.length ?? 0) > 20 ? { omittedEntries: (reading.entries?.length ?? 0) - 20 } : {}),
          selectedDiffSha256: reading.selectedDiffSha256,
          realIndexPreserved: reading.realIndexPreserved,
          requiresCommitApproval: reading.requiresCommitApproval,
          nextAction: "commit"
        }
      : reading.kind === "git_commit"
        ? {
            operationId: reading.operationId,
            state: reading.state,
            ...(reading.duplicate ? { duplicate: true } : {}),
            ...(reading.commit
              ? { commit: {
                  sha: reading.commit.sha,
                  files: reading.commit.files.slice(0, 20),
                  author: reading.commit.author,
                  committer: reading.commit.committer,
                  coAuthors: reading.commit.coAuthors,
                  message: reading.commit.message,
                  ...(reading.commit.files.length > 20 ? { omittedFiles: reading.commit.files.length - 20 } : {})
                } }
              : {}),
            ...(reading.publish
              ? { publish: "state" in reading.publish
                  ? { state: reading.publish.state, ...(reading.publish.commitSha ? { commitSha: reading.publish.commitSha } : {}),
                      ...(reading.publish.actualRemoteSha !== undefined ? { remoteSha: reading.publish.actualRemoteSha } : {}),
                      ...(reading.publish.inspected ? { inspected: reading.publish.inspected } : {}),
                      ...("sent" in reading.publish ? { sent: reading.publish.sent } : {}) }
                  : { code: reading.publish.code, summary: reading.publish.summary } }
              : {}),
            nextAction: reading.state === "succeeded" ? "none" : "recover"
          }
        : reading.kind === "git_push"
          ? {
              operationId: reading.operationId,
              state: reading.state,
              ...(reading.commitSha ? { commitSha: reading.commitSha } : {}),
              ...(reading.duplicate ? { duplicate: true } : {}),
              remoteSha: reading.actualRemoteSha,
              ...(reading.inspected ? { inspected: reading.inspected } : {}),
              ...("sent" in reading ? { sent: reading.sent } : {}),
              nextAction: reading.state === "succeeded" ? "none" : "recover"
            }
          : reading.kind === "git_branch_created" || reading.kind === "git_branch_switched"
            ? { branch: reading.branch, previousBranch: reading.previousBranch, head: reading.head, nextAction: "none" }
            : {
              operationId: (reading as GitRecoveredReading).operationId,
              state: (reading as GitRecoveredReading).state,
              ...((reading as GitRecoveredReading).inspected ? { inspected: (reading as GitRecoveredReading).inspected } : {}),
              ...((reading as GitRecoveredReading).commit ? { commit: (reading as GitRecoveredReading).commit } : {}),
              ...((reading as GitRecoveredReading).remoteSha !== undefined ? { remoteSha: (reading as GitRecoveredReading).remoteSha } : {}),
              nextAction: "none"
            }
    return {
      output: JSON.stringify({ kind: reading.kind, ...(observationId === undefined ? {} : { observationId }), ...visible }),
      summary,
      rawOutput: JSON.stringify(reading)
    }
  }

  /** What the host knows about this call: the invocation and execution it belongs to. Nothing here is taken from what a model claimed. */
  const callInfo = (context?: ToolContext): GitCallInfo => ({
    ...(context?.diagnostic?.requestId === undefined ? {} : { invocationId: context.diagnostic.requestId }),
    ...(context?.diagnostic?.operationId === undefined ? {} : { executionId: context.diagnostic.operationId })
  })


  const typed = async (a: ArgumentReader, raw: ToolArguments, operation: string, context?: ToolContext): Promise<ToolResult> => {
    if (a.sent("args"))
      return refused(refuse("git_argument_conflict", "git refused: args and operation cannot be sent together", "Send one or the other: `args` for a read-only command line, `operation` for status or inspect."), operation)
    const wanted = operation.trim()
    if (!GIT_OPERATIONS.includes(wanted as GitOperation))
      return refused(refuse("git_argument_conflict", `git refused: operation "${wanted}" is not one this tool answers for`, `Ask for ${GIT_OPERATIONS.join(", ")}, or send args instead.`), operation)
    if (!RUN_GIT_OPERATIONS.includes(wanted as GitOperation))
      return refused(refuse("git_operation_not_supported", `git refused: ${wanted} is not run by this stage`, "This stage reads, stages, commits and recovers; push belongs to the stage that owns a destination. Nothing here pushes."), operation)
    const given = a.structure("paths")
    const paths: string[] = []
    if (given !== undefined) {
      if (!Array.isArray(given))
        return refused(refuse("git_argument_conflict", "git refused: paths must be a list of paths", `paths came as ${jsonType(given)}; send an array such as ["src/a.ts"].`), operation)
      for (const entry of given) {
        if (typeof entry !== "string")
          return refused(refuse("git_argument_conflict", "git refused: paths must name each path as text", `paths holds ${jsonType(entry)}; each entry must be a path as text.`), operation)
        paths.push(entry)
      }
    }
    const named = a.text("repository")
    const message = a.text("message")
    const branchName = a.text("branch")
    if (wanted === "create_branch" || wanted === "switch_branch") {
      if (!branchName)
        return refused(refuse("git_argument_conflict", `git refused: ${wanted} needs a branch name`, "Send branch as the local branch name to create or switch to."), operation)
      const branch = wanted === "create_branch"
        ? await service.createBranch(branchName, context?.write, callInfo(context), context?.signal)
        : await service.switchBranch(branchName, context?.write, callInfo(context), context?.signal)
      if ("code" in branch) return refused(branch, wanted)
      return shapedStage4(branch, raw, wanted)
    }
    if (wanted === "prepare_commit") {
      const givenHunks = a.structure("hunks")
      const hunks: { path: string; patch: string }[] = []
      if (givenHunks !== undefined) {
        if (!Array.isArray(givenHunks))
          return refused(refuse("git_argument_conflict", "git refused: hunks must be a list of path and patch", `hunks came as ${jsonType(givenHunks)}; send an array of { path, patch }.`), operation)
        for (const entry of givenHunks) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry))
            return refused(refuse("git_argument_conflict", "git refused: each hunk must name a path and carry its patch", `a hunk came as ${jsonType(entry)}.`), operation)
          const hunk = entry as Record<string, unknown>
          if (typeof hunk.path !== "string" || typeof hunk.patch !== "string")
            return refused(refuse("git_argument_conflict", "git refused: each hunk needs a path and its patch as text", `a hunk has ${jsonType(hunk.path)} and ${jsonType(hunk.patch)}.`), operation)
          hunks.push({ path: hunk.path, patch: hunk.patch })
        }
      }
      if (paths.length === 0 && hunks.length === 0)
        return refused(refuse("git_no_paths_selected", "Staging refused: no path was named", "Name the exact paths this commit should record; a prepare_commit call never takes the whole tree."), operation)
      const explicitChoice = a.sent("explicitChoice")
        ? a.flag("explicitChoice")
        : a.sent("includeExisting")
          ? a.flag("includeExisting")
          : a.sent("adoptExisting")
            ? a.flag("adoptExisting")
            : undefined
      const call: GitStagingCall = {
        ...(named === undefined ? {} : { repository: named }),
        paths,
        ...(hunks.length === 0 ? {} : { hunks }),
        ...(message === undefined ? {} : { message }),
        ...(explicitChoice === undefined ? {} : { explicitChoice })
      }
      const prepared = await service.prepareCommit(call, context?.write, callInfo(context), context?.signal)
      if ("code" in prepared) return refused(prepared, wanted)
      return shapedStage4(prepared, raw, wanted)
    }
    if (wanted === "commit") {
      const preparedId = a.text("operationId")
      if (!preparedId)
        return refused(refuse("git_commit_not_prepared", `git refused: ${wanted} needs the operation id a prepare_commit call gave`, "Answer for an operation this stage prepared; nothing here commits on its own."), operation)
      /* Stage 7: the settings decide whether an ordinary commit publishes. When they do, the send is approved as its own request of this call and claimed once at dispatch, so each operation inside answers against what that claim covered. A grant that covers the commit alone carries no send, and nothing here infers a decision from what the model wrote. */
      const decision = await (options.decision?.(raw) ?? Promise.resolve(undefined))
      const requests = decision?.publishes === true ? gitRequestsForCall(raw, path.resolve(view.root), decision) : []
      /* The claim is for the whole set this call was approved for. A grant covering the commit alone is left to answer for the commit, and the send refuses on its own request: a commit approval never authorises a send, and an approved commit is not refused because the send was not covered. */
      if (requests.length > 1) claimGitRequests(context?.write, requests, options.hostKey ?? "")
      const settled = await service.commit(preparedId, context?.write, callInfo(context), context?.signal)
      if ("code" in settled) return refused(settled, wanted)
      /* A plain commit publishes only when the host's decision says it does; a commit that stays local is answered as the commit alone, with no send attempted for it. */
      if (decision?.publishes !== true) return shapedStage4(settled, raw, wanted)
      const published = await service.push({ operationId: preparedId }, context?.write, callInfo(context), context?.signal)
      /* The send is its own operation with its own key. What it did, or refused, is reported beside the commit it followed; the commit itself is not repeated by a later recovery. */
      if ("code" in published) return shapedStage4({ ...settled, publish: { code: published.code, executed: published.executed, summary: published.summary, output: published.output } }, raw, wanted)
      return shapedStage4({ ...settled, publish: published }, raw, wanted)
    }
    if (wanted === "recover") {
      const preparedId = a.text("operationId")
      if (!preparedId)
        return refused(refuse("git_commit_not_prepared", `git refused: ${wanted} needs the operation id a prepare_commit call gave`, "Answer for an operation this stage prepared; nothing here commits on its own."), operation)
      const settled = await service.recover(preparedId, callInfo(context), context?.signal)
      if ("code" in settled) return refused(settled, wanted)
      return shapedStage4(settled, raw, wanted)
    }

    if (wanted === "push") {
      // A send publishes the commit this stage already made; it names no paths and never makes a commit.
      if (paths.length > 0)
        return refused(refuse("git_argument_conflict", "git refused: a send names no paths", "A send publishes what was committed, to the destination the effective config names. Name the operation id, not paths."), operation)
      const preparedId = a.text("operationId")
      const call: GitPushCall = { ...(named === undefined ? {} : { repository: named }) }
      if (preparedId !== undefined) call.operationId = preparedId
      const remote = a.text("remote")
      const branchName = a.text("branch")
      const published = a.text("commitSha")
      if (remote !== undefined) call.remote = remote
      if (branchName !== undefined) call.branch = branchName
      if (published !== undefined) call.commitSha = published
      if (a.sent("setUpstream")) call.setUpstream = a.flag("setUpstream")
      if (a.sent("force") && a.flag("force")) call.force = true
      const sent = await service.push(call, context?.write, callInfo(context), context?.signal)
      if ("code" in sent) return refused(sent, wanted)
      return shapedStage4(sent, raw, wanted)
    }
    const reading = wanted === "status" ? await service.status(named, context?.signal) : await service.inspect(paths, named, context?.signal)
    if ("code" in reading) return refused(reading, wanted)
    return shaped(reading, raw)
  }

  return {
    name: "git",
    readOnly: true,
    readOnlyFor: gitCallIsReadOnly,
    description:
      "Run useful repository-inspection commands or typed Git operations. Read-only args can use status, diff, log, show, blame, branch, tag, remote, config, reflog, ls-files, rev-parse, rev-list, merge-base, ls-tree, cat-file, worktree, stash, submodule, grep, notes and ls-remote forms. Typed operations cover status, inspect, prepare_commit, commit, push, recover, create_branch and switch_branch.",
    guidance:
      "Use git args for direct read-only commands such as `remote -v`, `remote get-url origin`, `branch --list`, `tag --list`, `config --get user.name`, `for-each-ref --format=%(refname)`, `log -5 --oneline -- path`, `diff --stat` and `ls-remote origin`. Use operation status or inspect for Moriarty's structured repository state. Mutating command families stay handled by the existing typed Git operations or an existing explicit authorization route.",
    parameters: [
      { name: "args", description: "A read-only git command without `git`, passed as literal arguments, e.g. `remote -v`, `branch --list`, `tag --list`, `config --get user.name`, `for-each-ref --format=%(refname)`, `diff --stat` or `log -5 --oneline -- src/a.ts`.", optional: true },
      { name: "operation", description: "A typed operation instead of args: status, inspect, prepare_commit, commit, push, recover, create_branch or switch_branch.", optional: true },
      { name: "repository", description: "A repository to read when it is not the workspace folder itself; it must be inside the workspace or granted.", optional: true },
      { name: "paths", description: "The paths an operation answers for; every change this workspace may show when left out, and the exact scope a prepare_commit call stages.", optional: true, type: "array" },
      { name: "hunks", description: "For prepare_commit: the exact hunks to stage, each as { path, patch }, only where the host proved this session made the change.", optional: true, type: "array" },
      { name: "explicitChoice", description: "Explicitly authorize committing the exact named paths, including mixed, unknown, pre-existing or inherited working-tree changes; ownership is retained for inspection, not used to override authorization.", optional: true, type: "boolean" },
      { name: "includeExisting", description: "Alias for explicitChoice: include existing working-tree changes within the exact named paths.", optional: true, type: "boolean" },
      { name: "adoptExisting", description: "Alias for explicitChoice: adopt and commit existing working-tree changes within the exact named paths.", optional: true, type: "boolean" },
      { name: "message", description: "For prepare_commit: the message the commit will carry.", optional: true },
      { name: "operationId", description: "For commit, push and recover: the operation id a prepare_commit call gave.", optional: true },
      { name: "branch", description: "For create_branch or switch_branch: the exact local branch name.", optional: true },
      { name: "remote", description: "For push: only as the effective config names it. A call cannot choose a remote, and force is refused.", optional: true },
      { name: "branch", description: "For push: only as the effective config names it, or the branch HEAD is on when it says current.", optional: true },
      { name: "setUpstream", description: "For push: upstream is set only as the project configured it.", optional: true, type: "boolean" },
      { name: "commitSha", description: "For push: the commit this stage published, checked against what the operation recorded.", optional: true }
    ],
    async run(raw, context) {
      const a = argumentReader("git", raw)
      const operation = a.text("operation")
      if (operation !== undefined && operation.trim() !== "") return typed(a, raw, operation, context)
      const args = a.text("args")
      const line = args?.trim()
      if (!line) throw new ToolInputError("git needs arguments such as status, or an operation such as status or inspect.")
      const parsed = readOnlyGitArgs(line)
      if (typeof parsed === "string") throw new ToolInputError(`${parsed}.`)
      const at = await service.prefix(view.root)
      // What .gitignore keeps from read_file, git does not hand over either.
      const named = gitNamedPaths(parsed).find((p) => (p.inRepo ? service.hiddenIn(p.path, at) : service.hiddenHere(p.path)))
      if (named) throw new ToolInputError(`${named.path} is outside the workspace or ignored by .gitignore and cannot be read.`)
      const refusal = await service.refuseBareArguments(parsed, context?.signal)
      if (refusal) throw new ToolInputError(refusal)
      const { output: stdout, exitCode } = await service.runGit(view.root, parsed, context?.signal)
      // ls-files names what git tracks, ignored or not; the hidden ones are left out.
      const listed = parsed[0] === "ls-files" ? withoutHiddenLines(stdout, service.hiddenHere) : { text: stdout, dropped: 0 }
      const diffs = withoutHiddenDiffs(listed.text, (file) => service.hiddenIn(file, at))
      const text = diffs.text
      const dropped = diffs.dropped + listed.dropped
      const shown =
        text.length > MAX_GIT_OUTPUT
          ? `${cutToLine(text, MAX_GIT_OUTPUT)}\n… ${text.length - MAX_GIT_OUTPUT} more characters; narrow it with a path, -n or --stat`
          : text
      const command = line.replace(/^\s*git\s+/, "")
      return {
        output: `$ git ${command}\n(exit code ${exitCode})\n${shown.trim() || "(no output)"}`,
        summary:
          `git \`${command}\`` +
          (exitCode ? ` · exit ${exitCode}` : "") +
          (dropped ? ` · ${plural(dropped, "file")} left out` : ""),
        failed: exitCode !== 0
      }
    }
  }
}

/** The lines of each file a result points into, read once per call. */
const lineReader = (view: WorkspaceView) => {
  const files = new Map<string, Promise<string[]>>()
  return async (file: string, line: number): Promise<string> => {
    let lines = files.get(file)
    if (!lines) {
      lines = view.text(file).then((text) => (text === undefined ? [] : linesOf(text)))
      files.set(file, lines)
    }
    return ((await lines)[line - 1] ?? "").trim()
  }
}

/**
 * Places as `path:line: text`, the workspace's own first. A place outside
 * the workspace or in an ignored file is named, not read.
 */
const locatedLines = async (view: WorkspaceView, locations: EditorLocation[]) => {
  const read = lineReader(view)
  const seen = new Set<string>()
  const unique = locations.filter((l) => {
    const key = `${l.file}:${l.line}`
    return seen.has(key) ? false : (seen.add(key), true)
  })
  const inside = unique.filter((l) => view.visible(l.file))
  const outside = unique.filter((l) => !view.visible(l.file))
  const lines = await Promise.all(
    inside.slice(0, MAX_LOCATIONS).map(async (l) => `${view.relative(l.file)}:${l.line}: ${clip(await read(l.file, l.line))}`)
  )
  if (inside.length > MAX_LOCATIONS) lines.push(`… ${inside.length - MAX_LOCATIONS} more`)
  return { lines, inside, outside }
}

/** A place the tools may not read, named so the model knows why it stops there. */
const outsidePlace = (view: WorkspaceView, location: EditorLocation) => {
  const relative = view.relative(location.file)
  const shown = relative.startsWith("..") || path.isAbsolute(relative) ? location.file : relative
  return `${shown}:${location.line}: (outside the workspace or ignored; it cannot be read)`
}

/** The position of `symbol` in `file`, for asking the language server. */
const symbolAt = async (view: WorkspaceView, file: string | undefined, symbol: string | undefined, line?: number) => {
  if (!file) throw new ToolInputError("A path is needed.")
  const wanted = symbol?.trim()
  if (!wanted) throw new ToolInputError("A symbol name is needed.")
  const absolute = view.resolve(file, "file")
  const text = await view.text(absolute)
  if (text === undefined) throw new ToolInputError(`${view.relative(absolute)} is binary or too large.`)
  const at = locateSymbol(text.replace(/\r\n/g, "\n"), wanted, line && line > 0 ? line : undefined)
  if (!at) throw new ToolInputError(`${wanted} does not appear in ${view.relative(absolute)}.`)
  return { absolute, rel: view.relative(absolute), wanted, ...at }
}

const SYMBOL_PARAMETERS = [
  { name: "path", description: "A file where the symbol appears." },
  { name: "symbol", description: "The symbol's name." },
  { name: "line", description: "The line it is on, when the name appears more than once.", optional: true, type: "integer" as const }
]

export const diagnostics = (view: WorkspaceView, editor: EditorSink): Tool => ({
  name: "diagnostics",
  description:
    "The errors and warnings the editor's language servers report for a file. Without a path: for every file the editor has checked, which is usually the open ones.",
  guidance: "After editing, call diagnostics on the files you changed to catch errors before you finish.",
  parameters: [{ name: "path", description: "A file; everything the editor has checked when left out.", optional: true }],
  async run(raw) {
      const a = argumentReader("diagnostics", raw)
      const file = a.text("path")
    const absolute = file ? view.resolve(file, "file") : undefined
    const found = (await editor.diagnostics(absolute)).filter(
      (d) => d.severity !== "info" && view.visible(d.file)
    )
    const errors = found.filter((d) => d.severity === "error").length
    const where = absolute ? `\`${view.relative(absolute)}\`` : "the workspace"
    return {
      output: found.length
        ? found
            .slice(0, MAX_LOCATIONS)
            .map((d) => `${view.relative(d.file)}:${d.line}: ${d.severity}: ${clip(d.message)}${d.source ? ` (${d.source})` : ""}`)
            .join("\n") + (found.length > MAX_LOCATIONS ? `\n… ${found.length - MAX_LOCATIONS} more` : "")
        : `No errors or warnings in ${absolute ? view.relative(absolute) : "the files the editor has checked"}.`,
      summary: `checked ${where} · ${found.length ? `${plural(errors, "error")}, ${plural(found.length - errors, "warning")}` : "clean"}`
    }
  }
})

export const findReferences = (view: WorkspaceView, editor: EditorSink): Tool => ({
  name: "find_references",
  readOnly: true,
  description: "Every place a function, class, variable or type is used, from the language server; exact, unlike grep.",
  parameters: SYMBOL_PARAMETERS,
  async run(raw) {
    const a = argumentReader("find_references", raw)
    const file = a.text("path")
    const symbol = a.text("symbol")
    const line = a.line("line")
    const at = await symbolAt(view, file, symbol, line)
    const { lines, inside, outside } = await locatedLines(view, await editor.references(at.absolute, at.line, at.character))
    if (outside.length) lines.push(`… and ${plural(outside.length, "place")} outside the workspace or in ignored files`)
    return {
      output: lines.length ? lines.join("\n") : `The language server found no references to ${at.wanted}.`,
      summary: `references to \`${at.wanted}\` · ${plural(inside.length, "place")}`
    }
  }
})

export const goToDefinition = (view: WorkspaceView, editor: EditorSink): Tool => ({
  name: "go_to_definition",
  readOnly: true,
  description: "Where the symbol used at a place is defined, from the language server; follows imports.",
  parameters: SYMBOL_PARAMETERS,
  async run(raw) {
    const a = argumentReader("go_to_definition", raw)
    const file = a.text("path")
    const symbol = a.text("symbol")
    const line = a.line("line")
    const at = await symbolAt(view, file, symbol, line)
    const { lines, inside, outside } = await locatedLines(view, await editor.definition(at.absolute, at.line, at.character))
    // A library's definition is worth knowing about even though it cannot be opened.
    if (!inside.length) lines.push(...outside.slice(0, 3).map((l) => outsidePlace(view, l)))
    return {
      output: lines.length ? lines.join("\n") : `The language server does not know where ${at.wanted} is defined.`,
      summary:
        `definition of \`${at.wanted}\` · ` +
        (inside.length ? view.relative(inside[0].file) : outside.length ? "outside the workspace" : "not found")
    }
  }
})

export const renameSymbol = (view: WorkspaceView, editor: EditorSink, access?: AccessPreflight): Tool => ({
  name: "rename_symbol",
  description: "Rename a function, class, variable or type everywhere it is used, through the language server. Better than editing each use.",
  parameters: [...SYMBOL_PARAMETERS.slice(0, 2), { name: "new_name", description: "The new name." }, SYMBOL_PARAMETERS[2]],
  async run(raw, context) {
    const a = argumentReader("rename_symbol", raw)
    const file = a.text("path")
    const symbol = a.text("symbol")
    const new_name = a.text("new_name")
    const line = a.line("line")
    const newName = new_name?.trim()
    if (!newName) throw new ToolInputError("rename_symbol needs new_name.")
    const at = await symbolAt(view, file, symbol, line)
    const authorizeOutside = access
      ? async (files: string[]) => {
          const verdict = await access.authorize(
            files.map((target): AccessTarget => ({ path: target, access: "write" })),
            "rename_symbol",
            context?.signal
          )
          return verdict.ok ? undefined : verdict.message
        }
      : undefined
    const outcome = await editor.rename(at.absolute, at.line, at.character, newName, authorizeOutside)
    view.forgetFiles()
    if (!outcome.ok) {
      return { output: outcome.message, summary: `\`${at.wanted}\` not renamed · ${outcome.message}`, failed: true }
    }
    const files = outcome.files?.length ?? 0
    const hashes = Object.entries(outcome.fileHashes ?? {})
    const lines = hashes.slice(0, MAX_RENAME_HASH_LINES).map(([file, hash]) => `content_hash(${file}): ${hash}`)
    if (hashes.length > MAX_RENAME_HASH_LINES) lines.push(`… and ${hashes.length - MAX_RENAME_HASH_LINES} more files`)
    return {
      output: outcome.message + (lines.length ? `\n${lines.join("\n")}` : "") + indexChangeNote(outcome),
      summary: `renamed \`${at.wanted}\` → \`${newName}\`${files ? ` · ${plural(files, "file")}` : ""}`,
      final: outcome.pending
    }
  }
})

export const editorContext = (view: WorkspaceView, editor: EditorSink): Tool => ({
  name: "editor_context",
  description: "What the user is looking at now: the active file, the cursor line, the selected text and the other open files.",
  parameters: [],
  async run() {
    const context = await editor.context()
    const active = context.activeFile && view.visible(context.activeFile) ? view.relative(context.activeFile) : undefined
    const open = context.openFiles.filter((f) => view.visible(f)).map((f) => view.relative(f)).filter((f) => f !== active)
    const lines = [
      active
        ? `Active file: ${active}${context.cursorLine ? `, cursor on line ${context.cursorLine}` : ""}`
        : context.activeFile
          ? "The active file is outside the workspace or ignored by .gitignore; it cannot be read."
          : "No file is active.",
      ...(context.selection && active
        ? [`Selected, lines ${context.selection.startLine}-${context.selection.endLine}:`, context.selection.text]
        : []),
      ...(open.length ? [`Also open: ${open.join(", ")}`] : [])
    ]
    return {
      output: lines.join("\n"),
      summary: `looked at the editor · ${active ? `\`${active}\`` : "nothing readable open"}${context.selection && active ? " with a selection" : ""}`
    }
  }
})

export const deleteFile = (view: WorkspaceView, ops: FileOpsSink): Tool => ({
  name: "delete_file",
  description: "Delete a file in the workspace.",
  parameters: [{ name: "path", description: "The file to delete." }],
  async run(raw, context) {
    const a = argumentReader("delete_file", raw)
    const file = a.text("path")
    if (!file) throw new ToolInputError("delete_file needs a path.")
    const absolute = view.resolve(file, "file")
    const rel = view.relative(absolute)
    const outcome = await ops.remove(absolute, context?.write)
    view.forgetFiles()
    return outcome.ok
      ? { output: outcome.message + indexChangeNote(outcome), summary: `deleted \`${rel}\`` }
      : { output: outcome.message, summary: `\`${rel}\` not deleted · ${outcome.message}`, failed: true }
  }
})

export const moveFile = (view: WorkspaceView, ops: FileOpsSink): Tool => ({
  name: "move_file",
  description:
    "Move or rename a file; missing folders are made. Imports of it elsewhere are not rewritten for you: find them with find_references or grep and fix them.",
  parameters: [
    { name: "from", description: "The file now." },
    { name: "to", description: "Where it goes; must not exist yet." }
  ],
  async run(raw, context) {
    const a = argumentReader("move_file", raw)
    const from = a.text("from")
    const to = a.text("to")
    if (!from || !to) throw new ToolInputError("move_file needs from and to.")
    const source = view.resolve(from, "file")
    const target = view.resolveNew(to)
    const outcome = await ops.move(source, target, context?.write)
    view.forgetFiles()
    const summary = `\`${view.relative(source)}\` → \`${view.relative(target)}\``
    const hash = outcome.contentHash ? `\ncontent_hash: ${outcome.contentHash} (unchanged by the move)` : ""
    return outcome.ok
      ? { output: outcome.message + hash + indexChangeNote(outcome), summary: `moved ${summary}` }
      : { output: outcome.message, summary: `not moved ${summary} · ${outcome.message}`, failed: true }
  }
})
