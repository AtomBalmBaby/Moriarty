/**
 * The tools a chat model works with in one workspace folder: reading and
 * searching, and, where the host gives them somewhere to go, editing files
 * and running commands. Plain Node, no VS Code, so the same tools run in
 * the extension and in a headless eval; what needs the editor (edits,
 * the terminal, language servers) comes in as a sink.
 *
 * Everything stays inside the workspace boundary and respects team-blocked
 * and protected resources. Gitignore controls broad discovery and indexing,
 * not authorization for exactly addressed paths. Every result is capped.
 */
import fs from "fs"
import { logger } from "../../common/logger"
import { sourceLineCount } from "../../common/source-lines"
import type { AuthorizationSnapshot, BatchId,EngineExecutionRecord, ExecutionId, InvocationId, ManagedCommandConfig, ManagedCommandScope, SessionId } from "../../common/managed-command-contract"
import type { CaptureMode, ToolResultIntegrity, ToolResultSeverity } from "../../common/types"
import { BatchCoordinator } from "../command/batch-coordinator"
import type { ManagedExecutionEngine } from "../command/managed-execution"
import { diagnosticEvent } from "../diagnostics"
import type { GitServiceOptions } from "../git/service"
import type { SourceEvent } from "../todos/dependency-index"
import type { FavouriteService } from "../todos/favourites"
import { TodoRepository } from "../todos/repository"
import type { EvidenceAccess, TodoWriteRequest } from "../todos/types"

import { AccessPreflight,accessTargetsOf } from "./access-preflight"
import { argumentFailure, argumentObject, argumentReader, checkDeclaredArguments, getArgumentRecoveryNotes, jsonType, normalizeDeclaredArguments, normalizeToolArguments, positiveNumberArgument, structuredErrorResult, textArgument, ToolArgumentError, type ToolArguments, type ToolErrorDetail } from "./arguments"
import { formatResultIntegrity } from "./budget"
import { captureNotes, type CommandCaptureFacts } from "./command-evidence"
import { planReplacement, Replacement } from "./edit"
import { evidenceTools } from "./evidence"
import { getContentHashAlgorithm } from "./fingerprint"
import { indexChangeNote } from "./helpers"
import { FolderInstructions, folderInstructionsNote, InstructionFile, readRootInstructions } from "./instructions"
import { clip, linesOf, MAX_FILE_BYTES, MAX_GREP_FILE_BYTES, MAX_LINE_CHARS, plural, type SourceRead, type WalkBounds, type WalkCoverage, ToolInputError, WorkspaceView } from "./view"
import { sparseMutationSuccess, sparseMutationFailure } from "./mutation-result"
import { contentHash, LineEditError, lineEditFailure, LINE_EDIT_OPERATIONS, normalizeEditLinesArguments, type ContentSource, type EditReconciliation, type LineEditFailure, type LineEditFailureCode, type LineEditRequest, type MutationVerification, type RefreshedRange, type RequestedEditVerification } from "./line-edit"
import { coerceArguments, JsonSchema, McpToolSpec } from "./mcp"
import {
  deleteFile,
  diagnostics,
  editorContext,
  EditorSink,
  FileOpsSink,
  findFiles,
  findReferences,
  git,
  goToDefinition,
  insideGitRepository,
  moveFile,
  renameSymbol
} from "./more"
import type { GitHostCallDecision, OperationAuthorization, WriteOperation } from "./operation-authorization"
import { gitV2 } from "../git/v2"
import { bashTool } from "../bash/tool"
import { ToolCall, ToolSpec } from "./protocol"
import { type FingerprintCandidates, normalizeFingerprint, type ResolvedSource, type ResolvedTarget, resolveSourceTarget, type SourceResolverOptions } from "./source-resolver"
import { type TodoToolOptions,todoTools } from "./todos"
import { evaluateBounded, REGEX_EVALUATION_MS } from "./regex-bound"
import { ToolCallRepairOptions, ToolCallRepairRegistry } from "./tool-call-repair"
import { toolInstructionCatalog } from "./tool-instructions"

/**
 * An image a tool produced, as ordinary image evidence in the shape the existing
 * transport carries: a data URL, its MIME type, and its raw byte length.
 * The bytes never enter the model's textual context as base64; the loop delivers
 * them as image parts beside the tool result.
 */
export interface ToolResultImage {
  /** A data URL (`data:<mime>;base64,…`). */
  data: string
  mimeType: string
  /** Raw byte length before base64 encoding. */
  byteLength: number
  /** What the image is and where it came from, for the model and the step summary. */
  description?: string
}
export interface ToolResult {
  /** Internal execution lifecycle metadata, kept out of the provider-facing text unless explicitly requested. */
  executed?: boolean
  /** One line for the user: what was looked at and what came of it. */
  output: string
  /** One line for the user: what was looked at and what came of it. */
  summary: string
  /** Structured completeness and source provenance for this result and later transformations. */
  integrity?: ToolResultIntegrity
  /** Raw tool output before context/result budgeting; retained for evidence provenance. */
  rawOutput?: string
  /** Completeness and provenance of the raw tool output before context/result budgeting. */
  rawIntegrity?: ToolResultIntegrity
  /** The tool refused or went wrong; the output says why. */
  failed?: boolean
  /** Presentation severity, separate from failed and execution lifecycle. */
  severity?: ToolResultSeverity
  /**
   * The model should answer now without another tool: an edit is waiting
   * for review, and the open file shows both sides of it until then.
   */
  final?: boolean
  /**
   * What the model reads ahead of the output, and the user does not see in
   * the step: the instructions of a folder the call reached.
   */
  preface?: string
  execution?: {
    command: string
    exitCode?: number
    output: string
    /** Which stored byte stream each part of this result refers to, when the host captured them apart.
     * A reference names bytes that exist; it never stands in for bytes that were not received.
     */
    streams?: { stdout?: string; stderr?: string; terminal?: string }
    captureMode?: CaptureMode
  }
  /** The bytes as they arrived on each stream, before any presentation view. Stage 10 fills these from the real command sink. */
  rawStreams?: { stdout?: Buffer; stderr?: Buffer; terminal?: Buffer }
  /** The observation this result is an account of: the one the host recorded for this call, or the one a retrieval answered from. Written only when there is a real one. */
  /** What the transport actually delivered for this call, in arrival order. Only a real execution has one; it grants nothing (Rule 7). */
  capture?: CommandCaptureFacts
  observationId?: string
  /** Structured fields the host records with this observation. Verification reads them; the model does not see them. */
  observation?: { arguments: Record<string, string> }
  /** Why the call was refused, when the tool can name the condition precisely. */
  error?: ToolErrorDetail
  /**
   * Images this result produced, delivered as image parts beside the result text.
   * Reusable capability: any tool may carry image evidence; the browser adapter is
   * its first producer. Observation identity and evidence metadata stay on the result.
   */
  images?: ToolResultImage[]
}

/** What a running tool is told: when the user has stopped the reply, the write its approval allows, and the file the shared resolver settled on. */
export interface ToolContext {
  signal?: AbortSignal
  write?: OperationAuthorization
  diagnostic?: {
    operationId?: string
    requestId?: string
    step?: number
    invocationId?: string
  }
  /**
   * The file this call is about: the one the call named, or the one its content
   * fingerprint uniquely resolved to.
   */
  source?: ResolvedSource
}

export interface Tool extends ToolSpec {
  run(args: ToolArguments, context?: ToolContext): Promise<ToolResult>
}

const MIN_READ_LINES = 100
const DEFAULT_READ_LINES = 1000
const MAX_READ_LINES = 5000
const MAX_GREP_MATCHES = 40
/** Matches shown per file, so one noisy file does not hide the others. */
const MAX_GREP_PER_FILE = 10
/** Files named, with their match counts, beyond the ones whose lines are shown. */
const MAX_GREP_OTHER_FILES = 15
/** With this few matches in all, each is shown with the lines around it. */
const GREP_CONTEXT_MATCHES = 6
const GREP_CONTEXT_LINES = 2
const MAX_LIST_ENTRIES = 150
const MAX_SYMBOL_MATCHES = 15
/** A search gives up after this long and says what it did not reach. */
const SEARCH_BUDGET_MS = 8000
/** How long one search may consult the existing index before answering from the filesystem. */
const INDEX_CONSULT_MS = 2000
/** Longer lines (minified code) are matched on their start only, which bounds a slow pattern. */
const MAX_MATCHED_LINE_CHARS = 2000

/**
 * Where edits go: the editor in the extension, a scratch copy in the eval.
 * `apply` edits land at once and the model can carry on; `review` edits
 * wait as a diff for the user, and the model stops there. `read` gives a
 * file as the editor has it, unsaved changes included, when it is open.
 */
export interface EditSink {
  mode: "apply" | "review"
  read?(file: string): Promise<string | undefined>
  /** Make or show the change; resolves to what the model is told. `write` is the call's approval for a file outside the workspace. */
  edit(file: string, replacement: Replacement, write?: OperationAuthorization): Promise<EditOutcome>
  editLines?(file: string, request: LineEditRequest, save: boolean, write?: OperationAuthorization): Promise<EditOutcome>
  /** Make or show a new file; resolves to what the model is told. */
  create(file: string, content: string, write?: OperationAuthorization, invocationId?: string): Promise<EditOutcome>
}

/** One file the index should catch up with: an absolute file-system path, and what happened to it. */
export interface IndexChange { path: string; kind: "write" | "delete" }
/** How a `refresh` answered for the whole batch: the rows are current, there was nothing to do, or why it could not be done. */
export type IndexRefreshOutcome = { status: "synced" } | { status: "skipped"; reason: string } | { status: "failed"; reason: string }

export interface EditOutcome {
  ok: boolean
  error?: LineEditFailure
  contentHash?: string
  /** `disk` when the saved file was read back to produce contentHash. */
  contentSource?: ContentSource
  /** Whether the edit is saved to disk; `false` when it was left unsaved on purpose. */
  persisted?: boolean
  postSave?: EditReconciliation
  requestedEdits?: RequestedEditVerification
  previousHash?: string
  intendedHash?: string
  sourceVersion?: "changed" | "unchanged"
  previousSourceVersion?: "superseded"
  refreshedRanges?: RefreshedRange[]
  mutations?: MutationVerification[]
  transformationNotice?: string
  totalLines?: number
  finalText?: string
  createStatus?: "created" | "created_and_transformed" | "replaced" | "replaced_and_transformed" | "replaced_noop" | "already_exists" | "conflicted" | "unresolved"
  operationId?: string
  /** What the index refresh did for this change, when the tool refreshed it. */
  indexRefresh?: IndexRefreshOutcome
  message: string
  pending?: boolean
  /** Errors the editor reports in the file since the change; the message names them. */
  newErrors?: number
}

/** ` · 2 new errors`, for a step's line, when the change left any. */
const errorsNote = (outcome: EditOutcome) =>
  outcome.newErrors ? ` · ${plural(outcome.newErrors, "new error")}` : ""
/** What the model is told when a change landed but the index could not be told about it: the edit stands and is not to be repeated. Failed calls are logged by the loop. */
const indexRefreshNote = (outcome: EditOutcome) => 
{
  const refresh = outcome.indexRefresh
  if (!refresh || refresh.status !== "failed") return ""
  return ` Saved, but the search index could not be refreshed (${refresh.reason}); the edit is complete and must not be repeated. search_workspace may show stale results for this file until the index recovers.`
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const clipAroundMatch = (text: string, regex: RegExp, limit = MAX_LINE_CHARS): string =>
{
  if (text.length <= limit) return text
  regex.lastIndex = 0
  const match = regex.exec(text)
  if (!match) return clip(text)
  const index = match.index
  const start = Math.max(0, Math.min(index - Math.floor(limit / 2), text.length - limit))
  const end = Math.min(text.length, start + limit)
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`
}


/** The text itself as a pattern; lowercase means any case. */
const literalPattern = (pattern: string) =>
  new RegExp(escapeRegex(pattern), pattern === pattern.toLowerCase() ? "i" : "")

/** A pattern as a regex; a lowercase pattern ignores case. One that does not compile throws. */
const regexPattern = (pattern: string) => new RegExp(pattern, pattern === pattern.toLowerCase() ? "i" : "")

/** The `)` closing the `(` at `start`, or -1 when none closes it. */
const closingOf = (text: string, start: number) =>
{
  let depth = 0
  for (let index = start; index < text.length; index++)
  {
    const char = text[index]
    if (char === "\\")
    {
      index++
      continue
    }
    if (char === "[")
    {
      while (++index < text.length && text[index] !== "]") if (text[index] === "\\") index++
      continue
    }
    if (char === "(") depth++
    else if (char === ")" && --depth === 0) return index
  }
  return -1
}

/** The `]` closing the `[` at `start`, or the end of the text when none closes it. */
const closingBracket = (text: string, start: number) =>
{
  for (let index = start + 1; index < text.length; index++)
  {
    if (text[index] === "\\")
    {
      index++
      continue
    }
    if (text[index] === "]") return index
  }
  return text.length
}

/** The quantifier beginning at `index`, when one is there. */
const quantifierAt = (text: string, index: number) =>
{
  const char = text[index]
  if (char === "*" || char === "+") return char
  if (char === "{")
  {
    const end = text.indexOf("}", index)
    return end === -1 ? undefined : text.slice(index, end + 1)
  }
  return undefined
}

/** Whether an open-ended quantifier (`*`, `+`, or `{n,`) sits anywhere in `body`. */
const hasOpenEndedQuantifier = (body: string) =>
{
  for (let index = 0; index < body.length; index++)
  {
    const char = body[index]
    if (char === "\\")
    {
      index++
      continue
    }
    if (char === "[")
    {
      index = closingBracket(body, index)
      continue
    }
    // A lookbehind decides nothing about how much text one iteration matches.
    if (body.startsWith("(?<", index))
    {
      index = closingOf(body, index)
      continue
    }
    const quantifier = quantifierAt(body, index)
    if (quantifier === "*" || quantifier === "+" || quantifier?.endsWith(",}")) return true
  }
  return false
}

/** `body` split at the `|` sitting at its own depth, or undefined when there is none. */
const topLevelBranches = (body: string) =>
{
  const branches: string[] = []
  let current = ""
  for (let index = 0; index < body.length; index++)
  {
    const char = body[index]
    if (char === "\\")
    {
      current += body.slice(index, index + 2)
      index++
      continue
    }
    if (char === "[")
    {
      const end = closingBracket(body, index)
      current += body.slice(index, end + 1)
      index = end
      continue
    }
    if (char === "(")
    {
      const end = closingOf(body, index)
      current += body.slice(index, end + 1)
      index = end
      continue
    }
    if (char === "|")
    {
      branches.push(current)
      current = ""
      continue
    }
    current += char
  }
  branches.push(current)
  return branches.length > 1 ? branches : undefined
}

/** The characters one branch can begin with: literals, class members, a nested group's own. */
const leadingOf = (branch: string) =>
{
  const chars = new Set<string>()
  for (let index = 0; index < branch.length; index++)
  {
    const char = branch[index]
    if (char === "\\")
    {
      chars.add(branch[index + 1] ?? "")
      index++
      continue
    }
    if (char === "[")
    {
      const end = closingBracket(branch, index)
      for (const member of branch.slice(index + 1, end)) chars.add(member)
      index = end
      continue
    }
    if (char === "(")
    {
      // A lookbehind precedes the text; it says nothing about what comes first.
      if (branch.startsWith("(?<", index))
      {
        index = closingOf(branch, index)
        continue
      }
      const inner = branch.startsWith("(?", index) ? 2 : 1
      for (const member of leadingOf(branch.slice(index + inner, closingOf(branch, index)))) chars.add(member)
      index = closingOf(branch, index)
      continue
    }
    // An anchor, a quantifier and `.` do not name a character.
    if (char === "." || char === "^" || char === "$") continue
    if (quantifierAt(branch, index))
    {
      index++
      continue
    }
    chars.add(char)
    return chars
  }
  return chars
}

/**
 * Why an expression has no bound a search can enforce, or undefined when it is
 * bounded. Two shapes take unbounded time on one ordinary line: a quantified group
 * whose alternatives can reach the same characters, where every partition of the
 * text is tried, and a quantifier nested inside a quantified group. `RegExp.test`
 * is synchronous, so neither a deadline nor a cancellation can interrupt either
 * one; both are refused instead of allowed to hang.
 */
export const unboundedPatternReason = (pattern: string) =>
{
  const open: number[] = []
  for (let index = 0; index < pattern.length; index++)
  {
    const char = pattern[index]
    if (char === "\\")
    {
      index++
      continue
    }
    if (char === "[")
    {
      index = closingBracket(pattern, index)
      continue
    }
    if (char === "(")
    {
      if (pattern.startsWith("(?<", index))
      {
        index = closingOf(pattern, index)
        continue
      }
      open.push(index)
      continue
    }
    if (char !== ")") continue
    const start = open.pop()
    if (start === undefined) continue
    const quantifier = quantifierAt(pattern, index + 1)
    if (!quantifier) continue
    const body = pattern.slice(start + (pattern[start] === "?" ? 2 : 1), index)
    const branches = topLevelBranches(body)
    if (branches)
    {
      const sets = branches.map(leadingOf)
      for (let i = 0; i < sets.length; i++)
      {
        for (let j = i + 1; j < sets.length; j++)
        {
          for (const member of sets[i]) if (sets[j].has(member)) return `its group (${body}) offers alternatives reaching the same characters under ${quantifier}`
        }
      }
    }
    if (hasOpenEndedQuantifier(body)) return `its group (${body}) holds an open-ended quantifier under ${quantifier}`
  }
  return undefined
}

/**
 * The expressions one call is tried against, in order. An expression that does not
 * compile is refused with what to send instead, and is never silently searched for
 * as though it were plain text. An expression whose work no deadline in this host
 * can interrupt is not refused: its shape is reported and its evaluation is run
 * where the call may stop it, so the search still reaches a terminal state.
 */
const compileAttempts = (pattern: string) =>
{
  let primary: RegExp
  try
  {
    primary = regexPattern(pattern)
  }
  catch (error)
  {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ok: false as const,
      detail: argumentFailure("malformed_arguments", `grep: ${pattern} is not a valid regular expression (${detail}).`, {
        required_argument: "pattern",
        recovery: `Send pattern as a valid JavaScript regular expression, or search the text as written: ${escapeRegex(pattern)}`
      })
    }
  }
  const unbounded = unboundedPatternReason(pattern)
  const attempts: { regex: RegExp; note?: string }[] = [{ regex: primary }]
  if (/[.*+?^${}()|[\]\\]/.test(pattern)) attempts.push({ regex: literalPattern(pattern), note: "(Nothing matched as a regular expression; these match the text as written.)" })
  if (pattern.includes("\\\\"))
  {
    try
    {
      attempts.push({ regex: regexPattern(pattern.replace(/\\\\/g, "\\")), note: "(Nothing matched as written; these match with each doubled backslash read as one.)" })
    }
    catch
    {
      // An expression this reading cannot compile is not offered.
    }
  }
  return { ok: true as const, attempts, ...(unbounded ? { unbounded } : {}) }
}

/** Lines that declare `name` in the languages people mostly write. */
const definitionPattern = (name: string) => 
{
  const n = escapeRegex(name)
  return new RegExp(
    [
      `\\b(?:function\\*?|class|interface|type|enum|struct|trait|impl|def|fn|func|module|namespace|record|object)\\s+${n}\\b`,
      `\\b(?:const|let|var|val)\\s+${n}\\s*[=:]`,
      `^\\s*(?:(?:public|private|protected|static|readonly|async|override|abstract|get|set)\\s+)+\\*?${n}\\s*[(<=:]`,
      `^\\s*${n}\\s*\\([^)]*\\)\\s*(?::[^=]*)?\\{\\s*$`,
      `\\btype\\s+${n}\\s+(?:struct|interface)\\b`
    ].join("|")
  )
}

const listDir = (view: WorkspaceView): Tool => ({
  ...toolInstructionCatalog.lookupRequired("list_dir"),

  readOnly: true,


  async run(raw) 
{
    const a = argumentReader("list_dir", raw)
    const dir = a.text("path")
    const absolute = view.resolveExplicit(dir, "dir")
    const entries = view.entries(absolute)
    const shown = entries.slice(0, MAX_LIST_ENTRIES)
    const more = entries.length - shown.length
    const where = view.relative(absolute)
    return {
      output:
        shown.map((e) => (e.dir ? `${e.name}/` : e.name)).join("\n") +
        (more > 0 ? `\n… ${more} more` : "") || "(empty)",
      summary: `listed ${where === "." ? "the workspace root" : `\`${where}\``} · ${plural(entries.length, "entry", "entries")}`
    }
  }
})

const clampReadLines = (limit: number | undefined) => 
{
  const value = Number.isFinite(limit) ? Math.round(limit as number) : DEFAULT_READ_LINES
  return Math.min(MAX_READ_LINES, Math.max(MIN_READ_LINES, value))
}

/** A line number, read at the shared boundary with this tool's wording. */
const lineArgument = (rel: string, name: string, args: ToolArguments) =>
  positiveNumberArgument(rel, name, args, "a line number from 1")

/** The read settings, read through the host's configuration reader, so the mapping from settings to the tool is testable without VS Code. */
export const readFileSettings = (get: <T>(key: string, fallback: T) => T) => ({
  readFileMaxLines: clampReadLines(get("chatToolsMaxReadLines", DEFAULT_READ_LINES)),
  readFileAllowFullFile: get<boolean>("chatToolsAllowFullFileReadsBeyondMaxReadLines", false) === true
})

/** Most read calls named in an over-limit error; a longer file gets a count of the rest. */
const MAX_SUGGESTED_READS = 5

/** The read calls covering lines from..last, at most `limit` each and at most MAX_SUGGESTED_READS named. */
const suggestedReads = (from: number, last: number, limit: number) => 
{
  const shown: string[] = []
  let next = from
  while (next <= last && shown.length < MAX_SUGGESTED_READS) 
{
    shown.push(`  start_line=${next}, end_line=${Math.min(last, next + limit - 1)}`)
    next += limit
  }
  const rest = last - next + 1
  if (rest > 0) shown.push(`  … ${plural(Math.ceil(rest / limit), "more read")} of up to ${limit} lines, through line ${last}`)
  return shown.join("\n")
}

const overLimitMessage = (rel: string, from: number, last: number, total: number, limit: number, wholeFile: boolean) => 
{
  const subject = wholeFile
    ? `${rel} contains ${plural(total, "line")}.`
    : `${rel} lines ${from}–${last} are ${plural(last - from + 1, "line")}.`
  const remedy = wholeFile
    ? "Or enable the full-file limit override in Moriarty settings: \"Allow Full-File Reads Beyond Maximum Lines\" (moriarty.chatToolsAllowFullFileReadsBeyondMaxReadLines)."
    : "The full-file override does not apply to ranges; ranges stay within the maximum."
  return `read_file: ${subject}\nConfigured maximum: ${plural(limit, "line")}.\n\nUse multiple read_file calls:\n${suggestedReads(from, last, limit)}\n\n${remedy}`
}

const readFile = (view: WorkspaceView, maxLines = DEFAULT_READ_LINES, sink?: EditSink, allowFullFile = false): Tool => 
{
  const limit = clampReadLines(maxLines)
  const MAX_LINE_FRAGMENT_CHARS = 10_000
  return {
  ...toolInstructionCatalog.lookupRequired("read_file"),

    readOnly: true,
    hashAddressable: true,
//  description: `A file's lines, numbered. Pass only path, or full_file set to true, to read the whole file; a whole file longer than ${limit} lines is refused with suggested ranges, unless the user has allowed longer full-file reads. Read a range with start_line and end_line (start_line alone reads to the end of the file); a single line is start_line and end_line set to the same number. A range longer than ${limit} lines is refused, not cut short. Source lines are complete. Includes the content fingerprint of the entire authoritative editor document (including unsaved changes), for edit_lines. With no path, expected_hash resolves the file when it names exactly one current file the caller may use.`,
//  description: `Read numbered source lines and the current whole-file content fingerprint, including unsaved editor changes. Prefer whole-file reads when investigating an entire file: supply only path or full_file=true. Maximum ${limit} lines per call, unless whole-file override is enabled. When splitting a large file, use non-overlapping ranges. start_line and end_line are inclusive; omit end_line to read to EOF. Oversized requests are refused with suggested ranges, not truncated. Path may be omitted when expected_hash uniquely identifies a current authorized file.`,

    // full_line is still accepted for earlier calls but is not advertised: start_line and end_line set to the same number already read one line.

    async run(raw, context) 
{
      const a = argumentReader("read_file", raw)
      const file = a.text("path") ?? context?.source?.path
      if (!file) throw new ToolInputError("read_file needs a path, or an expected_hash that names exactly one file.")
      const absolute = view.resolveExplicit(file, "file")
      const rel = view.relative(absolute)
      /** A character offset: the number as it came, or its text spelling. Anything else is refused, not made into text. */
      const offsetText = (name: string): string | undefined => 
{
        const value = raw[name]
        if (!a.sent(name)) return undefined
        if (value === null)
          throw new ToolArgumentError(argumentFailure("invalid_argument_type", `${rel}: ${name} must be a character offset, not null.`, { required_argument: name }))
        if (typeof value !== "string" && typeof value !== "number")
          throw new ToolArgumentError(argumentFailure("invalid_argument_type", `${rel}: ${name} must be a character offset, not ${jsonType(value)}.`, { required_argument: name }))
        return String(value).trim()
      }
      const text = (await sink?.read?.(absolute)) ?? await view.text(absolute)
      if (text === undefined) throw new ToolInputError(`${rel} is binary or too large to read.`)
      const fullFile = a.flag("full_file", rel)
      // full_file takes precedence: range and full_line arguments sent with it are ignored, not validated.
      const single = fullFile ? false : a.flag("full_line", rel)
      const start = fullFile ? undefined : lineArgument(rel, "start_line", raw)
      const end = fullFile ? undefined : lineArgument(rel, "end_line", raw)
      const lines = linesOf(text)
      const fingerprint = await contentHash(text)
      const metadata = `content_hash: ${fingerprint}; total_lines: ${lines.length}`
      if (!lines.length) 
{
        const integrity: ToolResultIntegrity = {
          status: "complete",
          requested: { kind: "whole_file" },
          selected: { startLine: 0, endLine: 0, totalLines: 0 },
          delivered: { startLine: 0, endLine: 0, totalLines: 0 },
          source: { kind: "file", path: rel, contentHash: fingerprint, totalLines: 0 },
          rawChars: 0,
          deliveredChars: 0
        }
        return { output: `${rel} (lines 0–0 of 0)\n${metadata}`, summary: `read \`${rel}\` · empty`, integrity, rawOutput: `${rel} (lines 0–0 of 0)\n${metadata}` }
      }
      if (single) 
{
        if (start === undefined) 
{
          throw new ToolInputError(`${rel}: full_line needs start_line, the one line to read. full_line does not choose a line; pass start_line, or drop full_line to read a range.`)
        }
        if (start > lines.length) 
{
          throw new ToolInputError(`${rel}: full_line start_line ${start} is past the last line, ${lines.length}. Pass a start_line from 1 to ${lines.length}.`)
        }
        if (end !== undefined && end !== start) 
{
          throw new ToolInputError(`${rel}: full_line returns exactly one line, but end_line ${end} differs from start_line ${start}. For a range, drop full_line and pass start_line and end_line. For one line, drop end_line.`)
        }
        const line = lines[start - 1]
        const charStartRaw = offsetText("start_char")
        const charEndRaw = offsetText("end_char")
        const charStart = charStartRaw === undefined || charStartRaw === "" ? undefined : Number(charStartRaw)
        const charEnd = charEndRaw === undefined || charEndRaw === "" ? undefined : Number(charEndRaw)
        if ((charStart !== undefined && (!Number.isSafeInteger(charStart) || charStart < 1)) ||
            (charEnd !== undefined && (!Number.isSafeInteger(charEnd) || charEnd < 1))) 
{
          throw new ToolInputError(`${rel}: start_char and end_char must be positive character offsets within line ${start}.`)
        }
        if (charStart !== undefined && charEnd !== undefined && charEnd < charStart) 
{
          throw new ToolInputError(`${rel}: end_char ${charEnd} is before start_char ${charStart} on line ${start}.`)
        }
        if (charStart === undefined && charEnd !== undefined) 
{
          throw new ToolInputError(`${rel}: end_char needs start_char for line ${start}.`)
        }
        if (charStart === undefined && line.length > MAX_LINE_FRAGMENT_CHARS) 
{
          const endChar = Math.min(MAX_LINE_FRAGMENT_CHARS, line.length)
          const fragment = line.slice(0, endChar)
          const integrity: ToolResultIntegrity = {
            status: "partial",
            requested: { kind: "line", range: { startLine: start, endLine: start } },
            selected: { startLine: start, endLine: start, totalLines: lines.length },
            delivered: { startLine: start, endLine: start, totalLines: lines.length },
            source: { kind: "file", path: rel, contentHash: fingerprint, totalLines: lines.length },
            truncation: { stage: "per_result_cap", reason: "oversized source line", omittedChars: line.length - endChar, omittedLines: 0, nextCharStart: endChar + 1 },
            rawChars: line.length,
            deliveredChars: endChar
          }
          const rawOutput = `${rel} (line ${start} fragment characters 1–${endChar} of ${line.length})\n${metadata}\n${start}: ${fragment}`
          return {
            output: `${rawOutput}\n${formatResultIntegrity(integrity)}`,
            summary: `read \`${rel}:${start}\` · line exceeds budget · partial`,
            integrity,
            rawOutput
          }
        }
        if (charStart !== undefined) 
{
          const requestedEnd = charEnd ?? Math.min(line.length, charStart + MAX_LINE_FRAGMENT_CHARS - 1)
          const endChar = Math.min(requestedEnd, line.length)
          const fragment = line.slice(charStart - 1, endChar)
          const complete = endChar >= line.length
          const integrity: ToolResultIntegrity = {
            status: complete ? "complete" : "partial",
            requested: {
              kind: "line_fragment",
              range: { startLine: start, endLine: start },
              lineFragment: { line: start, startChar: charStart, endChar, totalChars: line.length, contentHash: fingerprint }
            },
            selected: { startLine: start, endLine: start, totalLines: lines.length },
            delivered: { startLine: start, endLine: start, totalLines: lines.length },
            source: { kind: "file", path: rel, contentHash: fingerprint, totalLines: lines.length },
            ...(complete ? {} : { truncation: { stage: "per_result_cap", reason: "line fragment requested", omittedChars: line.length - endChar, nextCharStart: endChar + 1 } }),
            rawChars: line.length,
            deliveredChars: fragment.length
          }
          const rawOutput = `${rel} (line ${start} fragment characters ${charStart}–${endChar} of ${line.length})\n${metadata}\n${start}: ${fragment}`
          return {
            output: complete ? rawOutput : `${rawOutput}\n${formatResultIntegrity(integrity)}`,
            summary: complete ? `read \`${rel}:${start}\` · full line` : `read \`${rel}:${start}\` · partial line characters ${charStart}–${endChar}`,
            integrity,
            rawOutput
          }
        }
        const integrity: ToolResultIntegrity = {
          status: "complete",
          requested: { kind: "line", range: { startLine: start, endLine: start } },
          selected: { startLine: start, endLine: start, totalLines: lines.length },
          delivered: { startLine: start, endLine: start, totalLines: lines.length },
          source: { kind: "file", path: rel, contentHash: fingerprint, totalLines: lines.length },
          rawChars: line.length,
          deliveredChars: line.length
        }
        const rawOutput = `${rel} (full line ${start})\n${metadata}\n${start}: ${line}`
        return { output: rawOutput, summary: `read \`${rel}:${start}\` · full line`, integrity, rawOutput }
      }
      const from = start ?? 1
      if (from > lines.length) 
{
        throw new ToolInputError(`${rel} has only ${plural(lines.length, "line")}.`)
      }
      if (end !== undefined && end < from) 
{
        throw new ToolInputError(`${rel}: end_line ${end} is before start_line ${from}. Pass an end_line from ${from} onward, or drop end_line to read from start_line.`)
      }
      const last = Math.min(end ?? lines.length, lines.length)
      const wholeFile = fullFile || (start === undefined && end === undefined)
      if (last - from + 1 > limit && !(wholeFile && allowFullFile)) 
{
        throw new ToolInputError(overLimitMessage(rel, from, last, lines.length, limit, wholeFile))
      }
      if (offsetText("start_char") !== undefined || offsetText("end_char") !== undefined) 
{
        if (from !== last) 
{
          throw new ToolInputError(`${rel}: start_char and end_char must be positive character offsets within the one source line; character offsets are only valid for exactly one source line; set start_line and end_line to the same line.`)
        }
        const charStartRaw = offsetText("start_char")
        const charEndRaw = offsetText("end_char")
        if (charStartRaw === "") throw new ToolInputError(`${rel}: start_char is required for a line fragment.`)
        const charStart = Number(charStartRaw)
        const charEnd = charEndRaw === undefined || charEndRaw === "" ? undefined : Number(charEndRaw)
        if (!Number.isSafeInteger(charStart) || charStart < 1 ||
            (charEnd !== undefined && (!Number.isSafeInteger(charEnd) || charEnd < 1))) 
{
          throw new ToolInputError(`${rel}: start_char and end_char must be positive character offsets within line ${from}.`)
        }
        if (charEnd !== undefined && charEnd < charStart) 
{
          throw new ToolInputError(`${rel}: end_char ${charEnd} is before start_char ${charStart} on line ${from}.`)
        }
        const line = lines[from - 1]
        if (charStart > line.length) throw new ToolInputError(`${rel}: start_char ${charStart} is past character ${line.length} on line ${from}.`)
        const endChar = Math.min(charEnd ?? Math.min(line.length, charStart + MAX_LINE_FRAGMENT_CHARS - 1), line.length)
        const fragment = line.slice(charStart - 1, endChar)
        const complete = endChar >= line.length
        const integrity: ToolResultIntegrity = {
          status: complete ? "complete" : "partial",
          requested: {
            kind: "line_fragment",
            range: { startLine: from, endLine: from },
            lineFragment: { line: from, startChar: charStart, endChar, totalChars: line.length, contentHash: fingerprint }
          },
          selected: { startLine: from, endLine: from, totalLines: lines.length },
          delivered: { startLine: from, endLine: from, totalLines: lines.length },
          source: { kind: "file", path: rel, contentHash: fingerprint, totalLines: lines.length },
          ...(complete ? {} : { truncation: { stage: "per_result_cap", reason: "line fragment requested", omittedChars: line.length - endChar, nextCharStart: endChar + 1 } }),
          rawChars: line.length,
          deliveredChars: fragment.length
        }
        const rawOutput = `${rel} (line ${from} fragment characters ${charStart}–${endChar} of ${line.length})\n${metadata}\n${from}: ${fragment}`
        return {
          output: complete ? rawOutput : `${rawOutput}\n${formatResultIntegrity(integrity)}`,
          summary: complete ? `read \`${rel}:${from}\` · full line` : `read \`${rel}:${from}\` · partial line characters ${charStart}–${endChar}`,
          integrity,
          rawOutput
        }
      }
      const body = lines
        .slice(from - 1, last)
        .map((line, i) => `${from + i}: ${line}`)
        .join("\n")
      const integrity: ToolResultIntegrity = {
        status: "complete",
        requested: wholeFile
          ? { kind: "whole_file" }
          : { kind: "range", range: { startLine: from, endLine: last } },
        selected: { startLine: from, endLine: last, totalLines: lines.length },
        delivered: { startLine: from, endLine: last, totalLines: lines.length },
        source: { kind: "file", path: rel, contentHash: fingerprint, totalLines: lines.length },
        rawChars: body.length,
        deliveredChars: body.length
      }
      const rawOutput = `${rel} (lines ${from}–${last} of ${lines.length})\n${metadata}\n${body}`
      return {
        output: rawOutput,
        summary: wholeFile ? `read \`${rel}\` · whole file` : `read \`${rel}:${from}–${last}\``,
        integrity,
        rawOutput
      }
    }
  }
}

const INTERNAL_IDENTIFIER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A bare UUID is a TODO or other internal identifier, which is never workspace text; the TODO list and evidence lookup hold it. */
const rejectInternalIdentifier = (tool: string, query: string) => 
{
  if (INTERNAL_IDENTIFIER.test(query)) 
{
    throw new ToolInputError(`${tool} was given an internal identifier, not workspace text. Task and evidence records are not in the workspace; search for the source name, such as a function, tool, or file name, instead.`)
  }
}

/** A search's scope as the call named it: the whole workspace, one folder, or one file. */
type SearchScope =
  | { kind: "workspace"; scope: string; absolute: string }
  | { kind: "directory"; scope: string; absolute: string }
  | { kind: "file"; scope: string; absolute: string }

/** What was really searched, counted against the scope's own files. */
interface SearchCoverage
{
  /** Files the scope produced. */
  enumerated: number
  /** Files whose content was matched against. */
  searched: number
  /** Files in scope whose content could not be read, with why. */
  unreadable: { file: string; reason: "oversized" | "binary" | "unreadable" }[]
  /** Files in scope that were never reached. */
  unsearched: number
  /** Why the search stopped: cancelled, the budget, the expression's own bound, or a failure. */
  stop?: "cancelled" | "budget" | "timed_out" | "failed"
  /** Why it stopped, said so the model can act on it. */
  stopReason?: string
  /** Where the candidates came from: the project's existing index, or the filesystem. */
  candidates?: "index" | "filesystem"
}

/** Why a file in scope has no searchable text, for the model to read. */
const unreadableNote = (reason: "oversized" | "binary" | "unreadable", maxBytes: number) =>
  reason === "oversized"
    ? `it is larger than the ${Math.round(maxBytes / 1024)} KB read bound`
    : reason === "binary"
      ? "it is binary"
      : "it could not be read"

/** The cancellation of one search, said so the model can act on it: nothing was searched. */
const grepCancelled = (signal?: AbortSignal) =>
  new ToolInputError(
    `grep was cancelled before it searched anything: the call was stopped${signal?.reason ? ` (${String(signal.reason)})` : ""}. ` +
      "No file was searched, so no statement about the workspace can be drawn from this call."
  )

/**
 * A promise this call will not wait past its own bound. The deadline or the
 * cancellation wins and the operation underneath is left to finish on its own.
 * It is what keeps a search from being held by the index: an index operation that
 * is busy, slow or never resolves cannot keep the call in preparation.
 */
const withinBudget = <T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T | undefined> =>
  new Promise<T | undefined>((resolve) =>
  {
    let settled = false
    const finish = (value: T | undefined): void =>
    {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const onAbort = (): void => finish(undefined)
    const timer = setTimeout(() => finish(undefined), Math.max(0, deadline - Date.now()))
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })
    promise.then((value) => finish(value), () => finish(undefined))
  })

/**
 * What the project's existing index already holds for one scope. Asked for only
 * within this call's bound and never waited on, and never asked at all for a file
 * the call names: whatever the index cannot answer is answered from the filesystem.
 */
const indexedRowsFor = async (
  index: WorkspaceSearchProvider | undefined,
  scope: SearchScope,
  signal: AbortSignal | undefined,
  deadline: number
): Promise<GrepRows | undefined> =>
{
  if (!index?.grepRows || scope.kind === "file" || signal?.aborted) return undefined
  try
  {
    return await withinBudget(index.grepRows({ kind: scope.kind, absolute: scope.absolute }, signal), Math.min(deadline, Date.now() + INDEX_CONSULT_MS), signal)
  }
  catch
  {
    return undefined
  }
}

/** Whether an indexed row is provably the file as it is on disk now. */
const rowIsCurrent = async (file: string, row: GrepRow): Promise<boolean> =>
{
  if (row.size === undefined || row.mtimeMs === undefined) return false
  try
  {
    const stat = await fs.promises.stat(file)
    return stat.size === row.size && stat.mtime.getTime() === row.mtimeMs
  }
  catch
  {
    return false
  }
}

/**
 * The files a directory or workspace search takes as candidates. The existing index
 * supplies them when it holds every file this view would search, so nothing is
 * missed and no directory is walked; otherwise the filesystem answers. Rows the
 * index holds for files the view ignores are simply not used, so the index can
 * never hide a match: the check is that every file the view would search is held.
 */
const candidatesFor = async (
  view: WorkspaceView,
  scope: SearchScope,
  indexed: GrepRows | undefined,
  bounds: WalkBounds
): Promise<{ walk: WalkCoverage; fromIndex: boolean }> =>
{
  if (scope.kind === "directory") return { walk: await view.filesUnderWithin(scope.absolute, bounds), fromIndex: false }
  // The view's own eligible set is its cached walk, so weighing it against the
  // index costs nothing on a search after the first one.
  const eligible = await view.files()
  if (indexed?.complete && eligible.every((file) => indexed.rows.has(file))) return { walk: { files: eligible }, fromIndex: true }
  return { walk: await view.filesWithin(bounds), fromIndex: false }
}

const grep = (view: WorkspaceView, index?: WorkspaceSearchProvider): Tool => ({
  ...toolInstructionCatalog.lookupRequired("grep"),

  readOnly: true,


  async run(raw, context)
  {
    const a = argumentReader("grep", raw)
    const pattern = a.text("pattern")
    const dir = a.text("path")
    if (!pattern) throw new ToolArgumentError(argumentFailure("missing_argument", "grep needs a pattern.", {
      required_argument: "pattern",
      recovery: "Send pattern as a JSON regular expression."
    }))
    rejectInternalIdentifier("grep", pattern.trim())
    // A cancelled call is reported as a cancellation. Nothing was searched, so no
    // statement about the workspace may be drawn from it.
    if (context?.signal?.aborted) throw grepCancelled(context.signal)
    // The expression is settled before anything is walked: a call that cannot be
    // evaluated is refused here, never after a search that hangs on it.
    const compiled = compileAttempts(pattern)
    if (!compiled.ok) throw new ToolArgumentError(compiled.detail)
    /** An expression whose work no deadline in this host can interrupt is run where the call may stop it. */
    const risky = compiled.unbounded

    const target = dir ? view.resolveExplicit(dir, "any") : undefined
    // One named file is searched on its own: no wider workspace is enumerated, and
    // the index is never consulted for it, so a call that names a file cannot be
    // held by an index that is busy, stale or unavailable.
    const scope: SearchScope =
      target === undefined
        ? { kind: "workspace", scope: ".", absolute: view.root }
        : view.isFile(target)
          ? { kind: "file", scope: view.relative(target), absolute: target }
          : { kind: "directory", scope: view.relative(target), absolute: target }
    /** A single file has no narrower path, so it is never told to narrow one. */
    const narrower = scope.kind === "file" ? "" : "; narrow the pattern or the path"
    const started = Date.now()
    const deadline = started + SEARCH_BUDGET_MS
    const bounds = { signal: context?.signal, budgetMs: SEARCH_BUDGET_MS }
    // Native grep has no file-size exclusion. The bounded worker streams eligible
    // text incrementally and keeps delivery and input limits separate.
    const maxBytes = Number.MAX_SAFE_INTEGER
    let walk: WalkCoverage
    let indexed: GrepRows | undefined
    let fromIndex = false
    if (scope.kind === "file")
    {
      walk = { files: [scope.absolute] }
    }
    else
    {
      // The project's existing index is consulted automatically for a directory or
      // workspace search: it supplies the candidates and the text it already holds.
      indexed = await indexedRowsFor(index, scope, context?.signal, deadline)
      const candidates = await candidatesFor(view, scope, indexed, bounds)
      walk = candidates.walk
      fromIndex = candidates.fromIndex
    }

    /**
     * The text one file is searched under: the index's own when the file on disk is
     * provably the same, so no stale row can hide a match, else a bounded read.
     */
    const sourceOf = async (file: string): Promise<SourceRead> =>
    {
      const row = indexed?.rows.get(file)
      if (row && !row.dirty && row.text !== undefined && (await rowIsCurrent(file, row))) return { text: row.text, bytes: Buffer.byteLength(row.text) }
      if (row?.skipReason && (await rowIsCurrent(file, row)))
      {
        if (/binary/i.test(row.skipReason)) return { unavailable: "binary" }
      }
      return view.sourceOf(file, { maxBytes, signal: context?.signal })
    }
    /** Files whose matches are shown: their lines, and which of them matched (0-based). */
    const scan = async (regex: RegExp) =>
    {
      const shownFiles: { file: string; lines: string[]; hits: number[]; count: number }[] = []
      /** Files with matches that got no lines of their own, with how many each has. */
      const others: { file: string; count: number }[] = []
      let shown = 0
      let total = 0
      const coverage: SearchCoverage = { enumerated: walk.files.length, searched: 0, unreadable: [], unsearched: 0, candidates: fromIndex ? "index" : "filesystem" }
      for (const [position, file] of walk.files.entries())
      {
        const rel = view.relative(file)
        if (scope.kind !== "workspace" && rel !== scope.scope && !rel.startsWith(`${scope.scope}/`)) continue
        if (context?.signal?.aborted)
        {
          coverage.stop = "cancelled"
          coverage.stopReason = "the call was cancelled"
          coverage.unsearched = walk.files.length - position
          break
        }
        if (Date.now() > deadline)
        {
          coverage.stop = "budget"
          coverage.stopReason = `the search budget of ${SEARCH_BUDGET_MS} ms ran out`
          coverage.unsearched = walk.files.length - position
          break
        }
        const read = await sourceOf(file)
        if ("unavailable" in read)
        {
          // A file whose content cannot be read is reported, never counted as a match.
          coverage.unreadable.push({ file: rel, reason: read.unavailable })
          continue
        }
        const lines = linesOf(read.text)
        const hits: number[] = []
        let count = 0
        let exhausted = false
        for (let i = 0; i < lines.length; i++)
        {
          // The budget is checked inside a file, not only between files: one long
          // file must not carry the whole search past its deadline.
          if ((i & 255) === 0 && Date.now() > deadline)
          {
            exhausted = true
            break
          }
          const line = lines[i]
          
          if (!regex.test(line)) continue
          count++
          if (hits.length < MAX_GREP_PER_FILE && shown + hits.length < MAX_GREP_MATCHES) hits.push(i)
        }
        if (exhausted)
        {
          coverage.stop = "budget"
          coverage.stopReason = `the search budget of ${SEARCH_BUDGET_MS} ms ran out`
          coverage.unsearched = walk.files.length - position
          break
        }
        coverage.searched++
        if (!count) continue
        total += count
        if (!hits.length)
        {
          others.push({ file: rel, count })
          continue
        }
        shown += hits.length
        shownFiles.push({ file: rel, lines, hits, count })
      }
      // A handful of matches come with the lines around them, as rg prints them:
      // what the model wants next is nearly always right there, and a read to
      // fetch it would cost a whole request.
      const around = total <= GREP_CONTEXT_MATCHES ? GREP_CONTEXT_LINES : 0
      const blocks = shownFiles.map(({ file, lines, hits, count }) =>
      {
        const rows: string[] = []
        let printed = -1
        for (const hit of hits)
        {
          const from = Math.max(printed + 1, hit - around)
          if (around && printed !== -1 && from > printed + 1) rows.push("--")
          for (let i = from; i <= Math.min(lines.length - 1, hit + around); i++)
          {
            // A later match inside this one's context is printed as a match when its turn comes.
            if (i > hit && hits.includes(i)) break
            // With context the indentation stays, so the lines read as the code they are.
            rows.push(`${i + 1}${i === hit ? ":" : "-"} ${i === hit ? clipAroundMatch(lines[i].trimEnd(), regex) : clip(around ? lines[i].trimEnd() : lines[i].trim())}`)
            printed = i
          }
        }
        return [file, ...rows, ...(count > hits.length ? [`… ${count - hits.length} more in this file`] : [])].join("\n")
      })
      return { blocks, others, total, coverage }
    }

    /**
     * An expression whose work this host cannot interrupt is evaluated in a worker
     * the call may stop, so the search reaches a truthful terminal state instead of
     * running past every bound. The matched lines come back with the worker.
     */
    const boundedScan = async (source: string, flags = "g") =>
    {
      const coverage: SearchCoverage = { enumerated: walk.files.length, searched: 0, unreadable: [], unsearched: 0, candidates: fromIndex ? "index" : "filesystem" }
      const boundedFiles = await Promise.all(walk.files.map(async (file) =>
      {
        const row = indexed?.rows.get(file)
        const text = row && !row.dirty && row.text !== undefined && (await rowIsCurrent(file, row)) ? row.text : undefined
        return { path: file, ...(text !== undefined ? { text } : {}) }
      }))
      const outcome = await evaluateBounded({
        files: boundedFiles,
        pattern: source,
        flags,
        deadlineMs: REGEX_EVALUATION_MS,
        signal: context?.signal,
        maxBytes,
        maxLineChars: MAX_MATCHED_LINE_CHARS,
        maxLinesPerFile: MAX_GREP_PER_FILE
      })
      if (outcome.stopped)
      {
        coverage.stop = outcome.stopped === "timed_out" ? "timed_out" : outcome.stopped === "cancelled" ? "cancelled" : "failed"
        coverage.stopReason = "detail" in outcome ? outcome.detail : "the evaluation could not be completed"
        coverage.unsearched = walk.files.length
        return { blocks: [], others: [], total: 0, coverage }
      }
      const blocks: string[] = []
      const others: { file: string; count: number }[] = []
      let total = 0
      for (const result of outcome.results)
      {
        const rel = view.relative(result.path)
        coverage.searched++
        if (!result.count) continue
        total += result.count
        if (!result.hits.length)
        {
          others.push({ file: rel, count: result.count })
          continue
        }
        const rows = result.hits.map((hit) => `${hit.line + 1}: ${clip(hit.text.trim())}`)
        blocks.push([rel, ...rows, ...(result.count > result.hits.length ? [`… ${result.count - result.hits.length} more in this file`] : [])].join("\n"))
      }
      for (const file of outcome.unreadable) coverage.unreadable.push({ file: view.relative(file), reason: "unreadable" })
      return { blocks, others, total, coverage }
    }

    // A pattern is tried as written, then as the models tend to mean it, until
    // something matches. Incremental bounded evaluation is used for every attempt.
    let found = risky ? await boundedScan(compiled.attempts[0].regex.source, compiled.attempts[0].regex.flags) : await scan(compiled.attempts[0].regex)
    let note: string | undefined
    for (const attempt of compiled.attempts.slice(1))
    {
      if (found.total || found.coverage.stop) break
      const again = risky ? await boundedScan(attempt.regex.source, attempt.regex.flags) : await scan(attempt.regex)
      if (again.total)
      {
        found = again
        note = attempt.note
        break
      }
      if (!again.coverage.stop && !found.coverage.stop && again.coverage.searched > found.coverage.searched) found = again
    }

    const { blocks, others, total, coverage } = found
    // Where else it matched, busiest first: enough for a narrower search.
    const elsewhere = [...others].sort((a, b) => b.count - a.count)
    const named = elsewhere.slice(0, MAX_GREP_OTHER_FILES).map(({ file, count }) => `${file} (${count})`)
    const notes: string[] = []
    if (elsewhere.length)
    {
      notes.push(
        `… also in ${named.join(", ")}` +
          (elsewhere.length > named.length ? ` and ${plural(elsewhere.length - named.length, "more file")}` : "") +
          narrower
      )
    }
    if (coverage.unsearched > 0)
    {
      notes.push(
        `… stopped early: ${plural(coverage.unsearched, "file")} of ${plural(coverage.enumerated, "file")} in scope were not searched` +
          ` (${coverage.stopReason ?? "the search stopped"})` +
          narrower
      )
    }
    if (walk.stopped === "limit")
    {
      notes.push(`… enumeration stopped at the ${plural(walk.files.length, "file")} limit; this scope holds more${narrower}`)
    }
    if (walk.stopped === "cancelled")
    {
      notes.push("… enumeration was cancelled before the scope was exhausted; the files past that point were never listed, so their number is unknown")
    }
    if (walk.stopped === "budget")
    {
      notes.push(`… enumeration stopped after ${plural(walk.files.length, "file")} within the ${SEARCH_BUDGET_MS} ms search budget; the files it did not reach are unknown in number`)
    }
    for (const { file, reason } of coverage.unreadable.slice(0, MAX_GREP_OTHER_FILES))
    {
      notes.push(`… ${file} was not searched: ${unreadableNote(reason, maxBytes)}`)
    }
    if (coverage.unreadable.length > MAX_GREP_OTHER_FILES)
    {
      notes.push(`… and ${plural(coverage.unreadable.length - MAX_GREP_OTHER_FILES, "more file")} in scope could not be read`)
    }

    // A search that searched nothing never says "No matches." It says what it did
    // not search and why, so no negative conclusion is drawn from it.
    if (coverage.searched === 0 && coverage.enumerated > 0)
    {
      throw new ToolInputError(
        `grep searched nothing: the scope held ${plural(coverage.enumerated, "file")} and none of them was searched` +
          (coverage.stopReason ? ` because ${coverage.stopReason}` : "") +
          (coverage.unreadable.length
            ? `; ${plural(coverage.unreadable.length, "file")} could not be read (${coverage.unreadable.slice(0, 3).map((entry) => `${entry.file}: ${unreadableNote(entry.reason, maxBytes)}`).join(", ")})`
            : "") +
          ". No statement about the searched content can be drawn from this call."
      )
    }
    if (coverage.enumerated === 0)
    {
      return {
        output: `Nothing to search: no files were found${scope.kind === "workspace" ? " in the workspace" : ` under \`${scope.scope}\``}.`,
        summary: `grep found no files${scope.kind === "workspace" ? "" : ` under \`${scope.scope}\``}`,
        integrity: { status: "complete", requested: { kind: "other" }, rawChars: 0, deliveredChars: 0 }
      }
    }

    const complete = !coverage.stop && coverage.unsearched === 0 && coverage.unreadable.length === 0 && !walk.stopped
    const files = blocks.length + others.length
    const headline = blocks.length
      ? [...(note ? [note] : []), ...blocks, ...notes].join("\n")
      : [
          complete
            ? "No matches."
            : `No matches in the ${plural(coverage.searched, "file")} searched; the search did not cover the whole scope.`,
          ...notes
        ].join("\n")
    const incompleteReason = coverage.stop
      ? coverage.stop === "cancelled"
        ? "search cancelled"
        : coverage.stop === "budget"
          ? "search budget exhausted"
          : coverage.stop === "timed_out"
            ? "the expression's evaluation was stopped at its bound"
            : "the evaluation failed"
      : walk.stopped === "limit"
        ? "file limit reached"
        : coverage.unreadable.length
          ? "files in scope could not be read"
          : "enumeration stopped early"
    return {
      output: headline,
      summary:
        `searched for \`${pattern}\`${scope.kind !== "workspace" ? ` in \`${scope.scope}\`` : ""} · ` +
        (total
          ? `${plural(total, "match", "matches")} in ${plural(files, "file")}`
          : complete
            ? "no matches"
            : `no matches in ${plural(coverage.searched, "file")} searched; incomplete`),
      ...(complete
        ? {}
        : {
            severity: "warning" as const,
            integrity: {
              status: "partial" as const,
              requested: { kind: "other" },
              truncation: { stage: "display" as const, reason: incompleteReason, omittedLines: coverage.unsearched },
              rawChars: headline.length,
              deliveredChars: headline.length
            }
          })
    }
  }
})

const findSymbol = (view: WorkspaceView): Tool => ({
  ...toolInstructionCatalog.lookupRequired("find_symbol"),

  readOnly: true,


  async run(raw, context) 
{
    const a = argumentReader("find_symbol", raw)
    const name = a.text("name")
    const wanted = name?.trim()
    if (!wanted) throw new ToolInputError("find_symbol needs a name.")
    const regex = definitionPattern(wanted)
    const found: string[] = []
    const started = Date.now()
    for (const file of await view.files()) 
{
      if (found.length >= MAX_SYMBOL_MATCHES) break
      if (context?.signal?.aborted || Date.now() - started > SEARCH_BUDGET_MS) break
      const text = await view.text(file)
      if (!text?.includes(wanted)) continue
      linesOf(text).forEach((line, i) => 
{
        if (found.length < MAX_SYMBOL_MATCHES && line.length <= MAX_MATCHED_LINE_CHARS && regex.test(line)) 
{
          found.push(`${view.relative(file)}:${i + 1}: ${clip(line.trim())}`)
        }
      })
    }
    return {
      output: found.length
        ? found.join("\n")
        : `No definition of ${wanted} found. Try grep for where it is used.`,
      summary: `looked up \`${wanted}\` · ${found.length ? plural(found.length, "definition") : "not found"}`
    }
  }
})

const EDIT_DESCRIPTION = {
  apply:
    "Change a file by replacing an exact piece of it. The change is applied and saved straight away; the user can undo it.",
  review:
    "Propose changing a file by replacing an exact piece of it. The user reviews the change as a diff in the editor and nothing is saved until they accept it. One edit at a time."
}

const MAX_NEW_FILE_CHARS = 100_000

const createFile = (view: WorkspaceView, sink: EditSink): Tool => ({
  ...toolInstructionCatalog.lookupRequired("create_file"),

  description:
    (sink.mode === "apply"
      ? "Create a new file with the given content, or replace the entire contents of an existing file. Missing folders are made and changes are written straight away."
      : "Propose a new file with the given content, or replace the entire contents of an existing file. The user reviews the change before it is saved."),

  async run(raw, context) 
{
    const a = argumentReader("create_file", raw)
    const file = a.text("path")
    const content = a.text("content")
    if (content === undefined) throw new ToolInputError("create_file needs content.")
    if (content.length > MAX_NEW_FILE_CHARS) throw new ToolInputError("That file is too large to create in one go.")
    const absolute = view.resolveNew(file)
    const rel = view.relative(absolute)
    const outcome = await sink.create(absolute, content, context?.write, context?.diagnostic?.requestId)
    if (!outcome.ok) 
{
      const rich = outcome.createStatus || outcome.contentHash
      if (!rich) return { output: outcome.message, summary: `\`${rel}\` not created · ${outcome.message}`, failed: true }
      const rawOutput = [
        `create_file: ${outcome.createStatus ?? "unresolved"}`,
        `save: ${outcome.persisted ? "completed" : "unresolved"}`,
        ...(outcome.contentHash ? [`final_hash: ${outcome.contentHash}`] : []),
        ...(outcome.intendedHash ? [`intended_hash: ${outcome.intendedHash}`] : []),
        "source_version: changed",
        ...(outcome.operationId ? [`operation_id: ${outcome.operationId}`] : [])
      ].join("\n")
      return sparseMutationFailure({ ok: false, error: { code: outcome.createStatus ?? "creation_failed", message: outcome.message } }, `\`${rel}\` not created · ${outcome.message}`, { rawOutput })
    }
    view.forgetFiles()
    if (outcome.createStatus) 
{
      const totalLines = outcome.totalLines ?? linesOf(content).length
      const rawOutput = [
        ...((outcome.createStatus === "replaced" || outcome.createStatus === "replaced_and_transformed" || outcome.createStatus === "replaced_noop") ? ["File was not created. Existing file contents have been replaced instead."] : []),
        `create_file: ${outcome.createStatus ?? "created"}`,
        `save: ${outcome.persisted ? "completed" : "pending"}`,
        `post_save: ${outcome.postSave === "applied_and_transformed" ? "transformed" : "exact"}`,
        `requested_edits: ${outcome.requestedEdits ?? "verified"}`,
        ...(outcome.contentHash ? [`content_hash: ${outcome.contentHash}`, `final_hash: ${outcome.contentHash}`, `next_expected_hash: ${outcome.contentHash}`] : []),
        ...(outcome.intendedHash ? [`intended_hash: ${outcome.intendedHash}`] : []),
        "source_version: changed",
        "previous_source_version: superseded",
        `total_lines: ${totalLines}`,
        ...(outcome.operationId ? [`operation_id: ${outcome.operationId}`] : []),
        ...(outcome.transformationNotice ? [`transformation_notice: ${outcome.transformationNotice}`] : [])
      ].filter((line, index, array) => !(index === array.length - 1 && line === "")).join("\n")
      return sparseMutationSuccess(
        {
          ok: true,
          ...(outcome.contentHash ? { hash: outcome.contentHash } : {}),
          lines: totalLines,
          ...(outcome.persisted === false ? { saved: false } : {})
        },
        outcome.createStatus === "replaced" || outcome.createStatus === "replaced_and_transformed" || outcome.createStatus === "replaced_noop"
          ? `replaced \`${rel}\` · ${plural(totalLines, "line")}${errorsNote(outcome)}`
          : `${outcome.createStatus === "created_and_transformed" ? "created and transformed" : "created"} \`${rel}\` · ${plural(totalLines, "line")}${errorsNote(outcome)}`,
        { rawOutput, createStatus: outcome.createStatus, persisted: outcome.persisted, postSave: outcome.postSave, operationId: outcome.operationId },
        { final: outcome.pending }
      )
    }
    const replacementExplanation = outcome.transformationNotice ?? outcome.message
    const isReplacement = outcome.createStatus === "replaced" || outcome.createStatus === "replaced_and_transformed" || outcome.createStatus === "replaced_noop"
    const totalLines = linesOf(content).length
    return sparseMutationSuccess(
      {
        ok: true,
        ...(outcome.contentHash ? { hash: outcome.contentHash } : {}),
        lines: totalLines,
        ...(outcome.persisted === false ? { saved: false } : {})
      },
      `${outcome.pending ? "proposed" : isReplacement ? "replaced" : "created"} \`${rel}\` · ${plural(totalLines, "line")}${errorsNote(outcome)}`,
      { replacementExplanation, contentHash: outcome.contentHash, persisted: outcome.persisted, message: outcome.message },
      { final: outcome.pending }
    )
  }
})

// Shared by tool sets/conversations: checkpoint, transaction and recovery stay together.
let mutationTail: Promise<unknown> = Promise.resolve()
const serializeMutation = <T>(run: () => Promise<T>): Promise<T> => 
{
  const result = mutationTail.then(run)
  mutationTail = result.then(() => undefined, () => undefined)
  return result
}

/** The one-line result for an edit_lines refusal: the error as JSON, for the model to read. Failed calls are logged by the loop. */
const lineEditErrorResult = (error: LineEditFailure): ToolResult => 
{
  const detail: ToolErrorDetail = {
    code: error.code,
    message: error.message,
    executed: false,
    current_hash: error.current_hash,
    required_argument: error.required_argument,
    candidates: error.candidates,
    recovery: error.recovery,
    current_text: undefined,
    total_lines: error.total_lines,
    source_version: error.source_version,
    mutation_occurred: error.mutation_occurred
  }
  return {
    output: JSON.stringify({
      ok: false,
      error: { ...detail, current_text: undefined },
      ...(error.current_hash ? { hash_algorithm: error.current_hash.split(":")[0] } : {})
    }),
    summary: `edit_lines failed · ${error.message}`,
    failed: true,
    severity: "error",
    error: detail
  }
}

const lineEditOutcomeErrorResult = (view: WorkspaceView, absolute: string, outcome: EditOutcome): ToolResult => 
{
  if (!outcome.error) return lineEditErrorResult(lineEditFailure("application_failed", outcome.message))
  const sourceVersion = outcome.sourceVersion ?? outcome.error.source_version ?? "unchanged"
  const mutationOccurred = outcome.error.mutation_occurred
    ?? (outcome.postSave === "conflicted" ? true : outcome.postSave === "unresolved" ? undefined : false)
  const rel = view.relative(absolute)
  const refreshed = (outcome.refreshedRanges ?? outcome.error.refreshed_ranges ?? []).map((range) => 
{
    const raw = range as RefreshedRange & { start_line?: number; end_line?: number }
    return {
      path: rel,
      start_line: raw.start_line ?? raw.startLine,
      end_line: raw.end_line ?? raw.endLine,
      ...(raw.uncertain ? { uncertain: true } : {})
    }
  })
  const error = {
    ...outcome.error,
    ...((outcome.totalLines !== undefined)
      ? { total_lines: outcome.totalLines }
      : {}),
    current_text: undefined,
    ...(refreshed.length ? { refreshed_ranges: refreshed } : {}),
    ...(outcome.mutations?.length ? { affected_mutations: outcome.mutations } : {}),
    ...(mutationOccurred === undefined ? { mutation_occurred: undefined } : { mutation_occurred: mutationOccurred }),
    source_version: sourceVersion
  }
  const output: Record<string, unknown> = {
    ok: false,
    error,
    ...(outcome.error.current_hash ? { hash_algorithm: outcome.error.current_hash.split(":")[0] } : {}),
    ...(outcome.contentHash ? { content_hash: outcome.contentHash, final_hash: outcome.contentHash, next_expected_hash: outcome.contentHash } : {}),
    ...(!outcome.contentHash && outcome.error.current_hash ? { current_hash: outcome.error.current_hash } : {}),
    ...(outcome.postSave ? { post_save: outcome.postSave === "applied_exactly" ? "exact" : outcome.postSave === "applied_and_transformed" ? "transformed" : outcome.postSave } : {}),
    ...(outcome.requestedEdits ? { requested_edits: outcome.requestedEdits } : {}),
    ...(refreshed.length ? { refreshed_ranges: refreshed } : {}),
    source_version: sourceVersion,
    ...(outcome.previousSourceVersion ? { previous_source_version: outcome.previousSourceVersion } : {})
  }
  const rawOutput = JSON.stringify(output)
  const detail: ToolErrorDetail = {
    code: error.code,
    message: error.message,
    executed: mutationOccurred === true ? true : false,
    current_hash: error.current_hash,
    required_argument: error.required_argument,
    candidates: error.candidates,
    recovery: error.recovery,
    current_text: undefined,
    total_lines: error.total_lines
  }
  return { output: rawOutput, summary: `edit_lines failed · ${outcome.error.message}`, failed: true, severity: "error", rawOutput, error: detail }
}

const editLines = (view: WorkspaceView, apply: NonNullable<EditSink["editLines"]>, resolve: (args: ToolArguments, context?: ToolContext) => Promise<ResolvedTarget>): Tool => ({
  ...toolInstructionCatalog.lookupRequired("edit_lines"),



    // A fingerprint read_file gave can name the file on its own, when it matches exactly one.
    hashAddressable: true,


  async run(raw, context) 
{
    const a = argumentReader("edit_lines", raw)
    if (!a.sent("expected_hash")) return lineEditErrorResult(lineEditFailure("missing_argument", "edit_lines requires expected_hash: the whole-file content fingerprint read_file gave for this source.", undefined, { required_argument: "expected_hash", recovery: "Read the file with read_file, then send its content_hash as expected_hash." }))
    const hash = normalizeFingerprint(a.raw("expected_hash"))
    if (!hash) return lineEditErrorResult(lineEditFailure("invalid_hash", "expected_hash is not a content fingerprint this tool can check.", undefined, { required_argument: "expected_hash", recovery: `Send it as ${getContentHashAlgorithm()}:<hex> exactly as read_file printed it.` }))
    if (!a.sent("edits")) return lineEditErrorResult(lineEditFailure("missing_argument", "edit_lines requires edits as a JSON array of operation objects.", undefined, { required_argument: "edits", recovery: "Read the file if needed, then send edits as an array of operation objects." }))
    const operations = a.raw("edits")
    if (!Array.isArray(operations)) return lineEditErrorResult(lineEditFailure(
      "invalid_argument_type",
      "edit_lines requires edits to be a JSON array of operation objects, not a string or other value.",
      undefined,
      { required_argument: "edits", recovery: "Read the file again if stale, then send edits as an array, for example [{\"operation\":\"replace\",\"start_line\":1,\"end_line\":1,\"content\":[\"new\"]}]." }
    ))
    const normalizedOperations = normalizeEditLinesArguments({ ...raw, edits: operations }).edits as unknown[]
    for (let index = 0; index < normalizedOperations.length; index++) 
{
      const edit = normalizedOperations[index]
      if (!edit || typeof edit !== "object" || Array.isArray(edit)) 
{
        return lineEditErrorResult(lineEditFailure("invalid_range", `Edit ${index + 1} must be an operation object.`, undefined, { required_argument: "operation" }))
      }
      const record = edit as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(record, "operation")) 
{
        return lineEditErrorResult(lineEditFailure("invalid_range", `Edit ${index + 1} has no "operation" key. Set "operation" to replace, delete, insert_before, insert_after, or replace_text; "type" and "op" are not operation keys.`, undefined, { required_argument: "operation" }))
      }
      const operation = record.operation
      if (typeof operation !== "string" || !LINE_EDIT_OPERATIONS.includes(operation)) 
{
        return lineEditErrorResult(lineEditFailure("invalid_range", `Edit ${index + 1}: "operation" must name one of ${LINE_EDIT_OPERATIONS.join(", ")}; received ${JSON.stringify(operation)}. "type" and "op" are not operation keys.`, undefined, { required_argument: "operation" }))
      }
      if (operation === "replace_text") 
{
        if (!Object.prototype.hasOwnProperty.call(record, "content") || typeof record.content !== "string") 
{
          return lineEditErrorResult(lineEditFailure("invalid_range", `Edit ${index + 1}: replace_text requires content as a string; an empty string removes old_text.`, undefined, { required_argument: "content" }))
        }
        if (!Object.prototype.hasOwnProperty.call(record, "old_text") || typeof record.old_text !== "string" || !record.old_text) 
{
          return lineEditErrorResult(lineEditFailure("invalid_range", `Edit ${index + 1}: replace_text requires a nonempty old_text.`, undefined, { required_argument: "old_text" }))
        }
      }
    }
    const source = context?.source ?? (await resolve(raw, context))
    if (!source.ok) return lineEditErrorResult(lineEditFailure(source.detail.code, source.detail.message, source.detail.current_hash, {
      required_argument: source.detail.required_argument,
      candidates: source.detail.candidates,
      recovery: source.detail.recovery,
      ...(source.detail.total_lines !== undefined ? { total_lines: source.detail.total_lines } : {}),
      ...(source.detail.code === "stale_hash" || source.detail.code === "hash_mismatch" ? { source_version: "unchanged", mutation_occurred: false } : {})
    }))
    const absolute = source.absolute
    // A real boolean stays a boolean: false means do not save, and an absent field keeps the default.
    const save = a.sent("save") ? a.flag("save") : true
    const outcome = await apply(source.absolute, { expected_hash: hash, edits: normalizedOperations }, save, context?.write ?? source.write)
    if (outcome.message.toLowerCase().includes("only some requested")) 
{
      outcome.requestedEdits = "partial"
      outcome.postSave = "partially_applied"
    }
    if (!outcome.ok) return lineEditOutcomeErrorResult(view, absolute, outcome)
    if (!outcome.contentHash) return lineEditErrorResult(lineEditFailure("application_failed", "The editor did not return the resulting document hash."))
    if (outcome.postSave || outcome.finalText !== undefined) 
{
      const rel = view.relative(absolute)
      const discrepancyRanges = outcome.postSave === "conflicted" ||
        outcome.postSave === "partially_applied" ||
        outcome.postSave === "unresolved"
        ? outcome.refreshedRanges ?? []
        : []
      const verificationIncomplete =
        (
          outcome.requestedEdits === "partial" ||
          outcome.requestedEdits === "conflicted" ||
          outcome.requestedEdits === "unresolved" ||
          outcome.postSave === "partially_applied" ||
          outcome.postSave === "conflicted" ||
          outcome.postSave === "unresolved" ||
          outcome.message.toLowerCase().includes("only some requested")
        )
      const richOutput = {
        ok: true,
        path: rel,
        save: outcome.persisted === false ? "unsaved" : "completed",
        post_save: outcome.postSave,
        requested_edits: outcome.requestedEdits ?? "verified",
        content_hash: outcome.contentHash,
        next_expected_hash: outcome.contentHash,
        hash_algorithm: outcome.contentHash.split(":")[0],
        content_source: outcome.contentSource,
        persisted: outcome.persisted ?? false,
        source_version: outcome.sourceVersion ?? "changed",
        previous_source_version: outcome.previousSourceVersion ?? "superseded",
        ...(outcome.transformationNotice ? { transformation_notice: outcome.transformationNotice } : {}),
        ...(outcome.totalLines !== undefined ? { total_lines: outcome.totalLines } : {}),
        ...(discrepancyRanges.length ? { refreshed_ranges: discrepancyRanges } : {}),
        index_refresh: outcome.indexRefresh?.status === "failed" ? { status: "failed", reason: outcome.indexRefresh.reason } : undefined,
        message: outcome.message + indexRefreshNote(outcome)
      }
      if (verificationIncomplete) {
        return sparseMutationFailure(
          { ok: false, error: { code: "partial_application", message: outcome.message, hash: outcome.contentHash, ...(discrepancyRanges.length ? { refreshed_ranges: discrepancyRanges } : {}) } },
          `edit_lines warning · save completed; requested edits are not fully verified${errorsNote(outcome)}`,
          richOutput
        )
      }
      return sparseMutationSuccess(
        {
          ok: true,
          hash: outcome.contentHash,
          ...(outcome.totalLines !== undefined ? { lines: outcome.totalLines } : {}),
          ...(outcome.persisted === false ? { saved: false } : {})
        },
        `edited \`${rel}\` by lines${errorsNote(outcome)}`,
        richOutput
      )
    }
    const verificationIncomplete =
      outcome.requestedEdits === "partial" ||
      outcome.requestedEdits === "conflicted" ||
      outcome.requestedEdits === "unresolved" ||
      outcome.postSave === "partially_applied" ||
      outcome.postSave === "conflicted" ||
      outcome.postSave === "unresolved" ||
      outcome.message.toLowerCase().includes("only some requested")
    if (verificationIncomplete) {
      return sparseMutationFailure(
        { ok: false, error: { code: "partial_application", message: outcome.message, hash: outcome.contentHash } },
        `edit_lines warning · save completed; requested edits are not fully verified${errorsNote(outcome)}`,
        { outcome, indexRefresh: outcome.indexRefresh, message: outcome.message + indexRefreshNote(outcome) }
      )
    }
    const finalText = outcome.finalText ?? await view.text(absolute)
    const lines = outcome.totalLines ?? (finalText !== undefined ? sourceLineCount(finalText) : undefined)
    return sparseMutationSuccess(
      {
        ok: true,
        hash: outcome.contentHash,
        ...(lines !== undefined ? { lines } : {}),
        ...(outcome.persisted === false ? { saved: false } : {})
      },
      `edited \`${view.relative(absolute)}\` by lines${errorsNote(outcome)}`,
      { outcome, indexRefresh: outcome.indexRefresh, message: outcome.message + indexRefreshNote(outcome) }
    )
  }
})

/** Retired exact-text replacement; registered only when `legacyEditFile` is set. Models edit with `edit_lines`. */
const editFile = (view: WorkspaceView, sink: EditSink): Tool => ({
  ...toolInstructionCatalog.lookupRequired("edit_file"),

  description: `${EDIT_DESCRIPTION[sink.mode]} Copy find from read_file output, without the line numbers, with enough lines that it matches once.`,


  async run(raw, context)
  {
    const a = argumentReader("edit_file", raw)
    const file = a.text("path")
    const find = a.text("find")
    const replace = a.text("replace")
    if (!file) throw new ToolInputError("edit_file needs a path.")
    if (find === undefined || replace === undefined)
    {
      throw new ToolInputError("edit_file needs find and replace.")
    }
    const absolute = view.resolveExplicit(file, "file")
    const rel = view.relative(absolute)
    const text = await view.text(absolute)
    if (text === undefined) throw new ToolInputError(`${rel} is binary or too large to edit.`)
    const plan = planReplacement(text, find, replace)
    if (typeof plan === "string") throw new ToolInputError(`${rel}: ${plan}${/[.\n]$/.test(plan) ? "" : "."}`)
    const lines =
      plan.startLine === plan.endLine ? `${plan.startLine + 1}` : `${plan.startLine + 1}-${plan.endLine + 1}`
    const outcome = await sink.edit(absolute, plan, context?.write)
    if (!outcome.ok)
    {
      return sparseMutationFailure(
        { ok: false, error: { code: "edit_failed", message: outcome.message } },
        `${rel} not changed · ${outcome.message}`,
        { outcome }
      )
    }
    return sparseMutationSuccess(
      {
        ok: true,
        ...(outcome.contentHash ? { hash: outcome.contentHash } : {}),
        ...(outcome.persisted === false ? { saved: false } : {})
      },
      `${outcome.pending ? "proposed an edit to" : "edited"} ${rel}:${lines}${errorsNote(outcome)}`,
      { outcome, message: outcome.message + indexRefreshNote(outcome) },
      { final: outcome.pending }
    )
  }
})

export interface WorkspaceTools {
  tools: Tool[]
  /** A line naming the top-level entries, so the model starts oriented. */
  orientation: string
  /** The root's instructions for agents (`AGENTS.md`), for the system prompt. */
  instructions?: InstructionFile
  /** The instruction files used so far: the root's, then each folder's as a tool reached it. */
  instructionFiles?(): string[]
  run(call: ToolCall, context?: ToolContext): Promise<ToolResult>
  invalidateRepairs?(): void
}

/**
 * Where commands run: a terminal in the extension. `ask` puts each one to
 * the user first; `allow` runs it straight away.
 */
export interface CommandSink {
  mode: "ask" | "allow"
  run(command: string, signal?: AbortSignal, options?: { mode?: "foreground" | "background"; sessionId?: string; cwd?: string; temporary?: boolean }): Promise<CommandOutcome>
}

export interface CommandOutcome {
  /** False when the user skipped it. */
  ran: boolean
  rejected?: {
    reason: string
    suggestedTool?: string
    suggestedArgs?: Record<string, unknown>
  }
  busy?: {
    sessionId: string
    executionId: string
  }
  executionId?: string
  sessionId?: string
  cwd?: string
  /** The tail of what it printed, ANSI stripped. */
  output: string
  exitCode?: number
  /**
   * The wait ran out before the command ended: `running` when it was left
   * to carry on (a server in the terminal), `stopped` when it was ended.
   */
  timedOut?: "running" | "stopped"
  /** It was stopped by the user's stop on its step; the reply carries on. */
  stoppedByUser?: boolean
  /** Per-stream byte references, when separate pipes were attached at launch. Never invented after the fact.
   * A merged PTY transcript is one `terminal` stream, not a stdout and a stderr.
   */
  streams?: { stdout?: string | Uint8Array; stderr?: string | Uint8Array; terminal?: string | Uint8Array }
  captureMode?: CaptureMode
  /** The bytes each stream actually gave, recorded in arrival order, with what the bound lost. A merged transcript is one stream, named as one. */
  capture?: CommandCaptureFacts
}

/** A hit from the embeddings index. Lines are 0-based, inclusive. */
export interface CodeHit {
  file: string
  startLine: number
  endLine: number
  score: number
  content: string
}

/** Search by meaning over the workspace's embeddings index. */
export interface CodeSearch {
  search(query: string): Promise<CodeHit[]>
}

const MAX_SEARCH_OUTPUT_CHARS = 6000

const searchCode = (view: WorkspaceView, index: CodeSearch): Tool => ({
  ...toolInstructionCatalog.lookupRequired("search_code"),

  readOnly: true,



  async run(raw) 
{
    const a = argumentReader("search_code", raw)
    const query = a.text("query")
    const wanted = query?.trim()
    if (!wanted) throw new ToolInputError("search_code needs a query.")
    // The index is built from the same files, but it is older than the
    // rules: nothing ignored since comes back through it.
    const hits = (await index.search(wanted)).filter((hit) => view.visible(hit.file))
    const blocks: string[] = []
    let used = 0
    for (const hit of hits) 
{
      const header = `${view.relative(hit.file)}:${hit.startLine + 1}-${hit.endLine + 1} (relevance ${hit.score.toFixed(2)})`
      const block = `${header}\n${hit.content.trimEnd()}`
      if (used + block.length > MAX_SEARCH_OUTPUT_CHARS) 
{
        blocks.push(`${header}\n… (not shown; read_file it)`)
        continue
      }
      blocks.push(block)
      used += block.length
    }
    return {
      output: blocks.length
        ? blocks.join("\n\n")
        : "Nothing in the index matched well. Try other words, or grep for a name.",
      summary: `searched the index for \`${wanted}\` · ${plural(hits.length, "hit")}`
    }
  }
})

const searchWorkspace = (view: WorkspaceView, index: WorkspaceSearchProvider): Tool => ({
  ...toolInstructionCatalog.lookupRequired("search_workspace"),

  readOnly: true,




  async run(raw, context) 
{
    const a = argumentReader("search_workspace", raw)
    const query = a.text("query")
    const mode = a.text("mode")
    const pathArg = a.text("path")
    const limit = a.number("limit")
    const offset = a.number("offset")
    const wanted = query?.trim()
    if (!wanted) throw new ToolInputError("search_workspace needs a nonempty query.")
    rejectInternalIdentifier("search_workspace", wanted)
    const selectedMode = mode || "auto"
    if (selectedMode !== "auto" && selectedMode !== "path" && selectedMode !== "symbol" && selectedMode !== "literal" && selectedMode !== "regex") 
{
      throw new ToolInputError("search_workspace mode must be auto, path, symbol, literal, or regex.")
    }
    const pageSize = limit === undefined ? 20 : Number(limit)
    const pageOffset = offset === undefined ? 0 : Number(offset)
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 || !Number.isSafeInteger(pageOffset) || pageOffset < 0) 
{
      throw new ToolInputError("limit must be 1-100 and offset must be a nonnegative integer.")
    }
    const result = await index.search({ query: wanted, mode: selectedMode, path: pathArg || undefined, limit: pageSize, offset: pageOffset }, view.root, context?.signal)
    return {
      output: JSON.stringify({ query: wanted, mode: selectedMode, total: result.total, offset: pageOffset, limit: pageSize, results: result.results.map((hit) => ({
        path: hit.path,
        line: hit.line,
        column: hit.column,
        category: hit.category,
        symbol: hit.symbol,
        kind: hit.kind,
        preview: hit.preview,
        source: hit.source
      })) }),
      summary: `searched workspace for \`${wanted}\` · ${plural(result.total, "match")}`
    }
  }
})

/** What the tools can reach beyond reading files, when the host provides it. */
export interface ToolExtras {
  edits?: EditSink & Partial<FileOpsSink>
  /**
   * Registers the retired exact-text `edit_file` for internal callers and tests.
   * Model-facing sessions never set it; they edit with `edit_lines`.
   */
  legacyEditFile?: boolean
  commands?: CommandSink
  managedCommands?: {
    engine: ManagedExecutionEngine
    config: ManagedCommandConfig
    scope: () => ManagedCommandScope
    authorization: () => AuthorizationSnapshot
    onWait?: (request: {
      executionIds: ExecutionId[]
      condition: "one" | "any" | "all"
      hostWaitTimeoutMs: number
    }) => void
    onWaitSettled?: (request: {
      executionIds: ExecutionId[]
      condition: "one" | "any" | "all"
      hostWaitTimeoutMs: number
    }, result: { state: "satisfied" | "timed_out" | "cancelled" | "wait_timeout" | "superseded"; executions: readonly EngineExecutionRecord[] }) => void | Promise<void>
    onCancel?: (executionIds: readonly ExecutionId[]) => void
  }
  codeSearch?: CodeSearch
  workspaceSearch?: WorkspaceSearchProvider
  /** The editor's language servers and open files. */
  editor?: EditorSink
  /** The maximum number of lines a single `read_file` result may show. */
  readFileMaxLines?: number
  /** Whether a whole-file `read_file` may return more lines than `readFileMaxLines`; off by default. */
  readFileAllowFullFile?: boolean
  /** Whether `git` is offered when the root is in a repository; on by default. */
  git?: boolean
  /** Whether the project's `AGENTS.md` files are read; on by default. */
  instructions?: boolean
  /** The canonical native TODO service and host-trusted chat scope. */
  todos?: { repository: TodoRepository; scope: TodoWriteRequest; onChanged: () => void; options?: TodoToolOptions }
  /** Tools from MCP servers the user set up, and how to call one. */
  mcp?: McpSink
  /**
   * Asks before a call touches a path outside the workspace. Without it,
   * such paths are refused, as they always were.
   */
  access?: AccessPreflight
  /**
   * Where the project keeps fingerprints, for a call that names a file by its
   * content instead of its path. Candidates only: the current content decides.
   */
  fingerprintIndex?: FingerprintCandidates
  /** Files open in the editor, whose buffer may not be what the index recorded. */
  openFiles?: () => string[]
  /** Stage 2's read-only access service for this project, when the host holds one: it registers `query_evidence`. Without it the tool is not offered, so no message may recommend it. Stage 6's single-item preference write is registered only when the host also holds the project scope (design §7). */
  evidence?: { access: EvidenceAccess; favourites?: FavouriteService }
  /** Stage 3's Git service options, when the host has the stores and the conversation this call belongs to. */
  gitOptions?: Omit<GitServiceOptions, "view">
  /** Opt-in hierarchical Moriarty tool implementation. When enabled, public tool identity remains git and the legacy implementation is hidden. */
  hierarchicalToolsEnabled?: boolean
  /**
   * The native integrated browser tool, when the host exposes a browser capability.
   * Built by the host from its own editor surface; absent when no capability exists,
   * so the tool is not offered and no message may recommend it.
   */
  browser?: Tool
  /**
   * The Bootstrap extension-lifecycle tool, when the host exposes it under
   * `moriarty.bootstrap.enabled`. Built by the host from its own instance state;
   * absent when the setting is off, so the tool is not offered and no message
   * may recommend it.
   */
  bootstrap?: Tool
  /** Stage 7: what the settings and this conversation's recorded restriction decide for one git call. The host supplies it; nothing a model writes can add to it. */
  gitCallDecision?: (args: Record<string, unknown>) => Promise<GitHostCallDecision>
  /** In-memory bounds and lifetime for validation-failed calls that can be repaired. */
  toolCallRepair?: ToolCallRepairOptions
}

/**
 * Where MCP tools go: the host has the servers running, puts each call to
 * the user as it says, and turns the answer into a result.
 */
export interface McpSink {
  tools: McpToolSpec[]
  call(tool: McpToolSpec, args: Record<string, unknown>, context?: ToolContext): Promise<ToolResult>
}

const mcpTool = (spec: McpToolSpec, sink: McpSink): Tool => ({
  ...spec,
  run: (args, context) => sink.call(spec, coerceArguments(spec.schema as JsonSchema | undefined, args), context)
})

/** Arguments that name a place in the workspace, whose folders' instructions apply. */
const PLACE_ARGUMENTS = ["path", "from", "to"]

/** The declared key for hierarchical tool discovery. It belongs to the `moriarty` section, so it is
 * read against the root configuration; the extension's own `moriarty` section never holds it. */
export const HIERARCHICAL_TOOLS_SETTING = "moriarty.hierarchicalToolsEnabled"

/** A reader for boolean settings resolved against the root configuration. */
export interface RootSettingsReader
{
  get(key: string, fallback: boolean): boolean
}

/** Whether hierarchical tool discovery is enabled. */
export const hierarchicalToolsEnabled = (reader: RootSettingsReader): boolean =>
  reader.get(HIERARCHICAL_TOOLS_SETTING, false)

/**
 * The repository inspection tool under the public name `git`: the
 * hierarchical implementation when the opt-in setting is on, the original
 * otherwise. Recorded at debug level, so the effective setting, the chosen
 * implementation and the advertised contract are visible at registration.
 */
const resolveGitTool = (view: WorkspaceView, extras: ToolExtras): Tool | undefined =>
{
  if (extras.git === false || !insideGitRepository(view.root)) return undefined
  const hierarchical = extras.hierarchicalToolsEnabled === true
  const tool = hierarchical
    ? gitV2(view, { ...(extras.gitOptions ?? {}), access: extras.access })
    : git(view, { ...(extras.gitOptions ?? {}), access: extras.access })
  logger.debug(`[HierarchicalTools] moriarty.hierarchicalToolsEnabled=${hierarchical} implementation=${hierarchical ? "hierarchical" : "legacy"} git contract=${tool.name}(${tool.parameters.map((parameter) => parameter.name).join(", ")})`)
  return tool
}

/**
 * The reading tools, plus `search_code`, the editor's tools, `create_file`,
 * `edit_lines` and its kin, and `run_command`, when there is an index to search, an
 * editor to ask, somewhere for edits to go and a terminal to run in.
 * `root` is the folder, or a view of it the host already made (so its
 * sinks can share the view's rules).
 */
export const workspaceTools = (
  root: string | WorkspaceView,
  ignoredGlobs: string[] = [],
  extras: ToolExtras = {}
): WorkspaceTools => 
{
  const { edits, commands, codeSearch, workspaceSearch, editor, readFileMaxLines, readFileAllowFullFile } = extras
  const view =
    typeof root === "string" ? new WorkspaceView(root, ignoredGlobs, edits?.read?.bind(edits)) : root
  const repairRegistry = new ToolCallRepairRegistry(extras.toolCallRepair)
  /** The shared resolver: a call may name its file by the fingerprint it was given. */
  const resolverOptions: SourceResolverOptions = {
    view,
    index: extras.fingerprintIndex,
    openFiles: extras.openFiles,
    cache: new Map<string, string[]>(),
    authorize: (targets, tool, signal) =>
      extras.access ? extras.access.authorize(targets, tool, signal) : Promise.resolve({ ok: true })
  }

  /** What a mutating tool does to the file it names, for the write that allows it. */
  const mutationOperationOf = (name: string): WriteOperation | undefined => 
{
    if (name === "create_file") return "create"
    if (name === "delete_file") return "remove"
    if (name === "move_file") return "move"
    return name === "edit_lines" ? "edit" : undefined
  }

  /** A tool that can be pointed at a file by content, resolved the same way for every caller. */
  const resolveFor = (tool: string, kind: "read" | "write", operation?: WriteOperation) =>
    (args: ToolArguments, context?: ToolContext): Promise<ResolvedTarget> =>
      resolveSourceTarget(resolverOptions, { tool, args, kind, operation, signal: context?.signal })
  const gitTool = resolveGitTool(view, extras)
  const tools = [
    ...(codeSearch ? [searchCode(view, codeSearch)] : []),
    ...(editor ? [editorContext(view, editor)] : []),
    listDir(view),
    findFiles(view, workspaceSearch),
    ...(workspaceSearch ? [searchWorkspace(view, workspaceSearch)] : []),
    readFile(view, readFileMaxLines, edits, readFileAllowFullFile),
    grep(view, workspaceSearch),
    findSymbol(view),
    ...(editor ? [goToDefinition(view, editor), findReferences(view, editor), diagnostics(view, editor)] : []),
    ...(gitTool ? [gitTool] : []),
    ...(extras.browser ? [extras.browser] : []),
    ...(extras.bootstrap ? [extras.bootstrap] : [])
  ]
  if (edits && extras.legacyEditFile) tools.push(editFile(view, edits))
  if (edits) tools.push(createFile(view, edits))
  if (edits?.editLines) 
{
    tools.push(editLines(view, (file, request, save, write) =>
      edits.editLines!(file, request, save, write), resolveFor("edit_lines", "write", "edit")))
  }
  tools.push({
  ...toolInstructionCatalog.lookupRequired("repair_tool_call"),





    readOnly: true,
    async run(args, context) 
{
      const id = typeof args.repair_call_id === "string" ? args.repair_call_id : ""
      const repaired = repairRegistry.repair(id, args.corrections)
      if ("error" in repaired) 
{
        return structuredErrorResult(argumentFailure("missing_argument", `repair_tool_call: ${repaired.error}`, {
          required_argument: "repair_call_id",
          recovery: "Use a current repair_call_id returned with a validation failure, or call the original tool again."
        }), "repair_tool_call")
      }
      const retained = repairRegistry.get(repaired.originalCallId)
      if (!retained) return structuredErrorResult(argumentFailure("document_unavailable", "repair_tool_call: the retained invocation is unavailable.", {
        required_argument: "repair_call_id",
        recovery: "Call the original tool again; complete original arguments are no longer retained."
      }), "repair_tool_call")
      const target = tools.find((item) => item.name === repaired.call.name)
      if (!target) return structuredErrorResult(argumentFailure("document_unavailable", `repair_tool_call: tool "${repaired.call.name}" is no longer available.`, {
        required_argument: "repair_call_id",
        recovery: "Call the original tool again in the current workspace."
      }), "repair_tool_call")
      const result = await runTool(target, repaired.call, {
        ...context,
        diagnostic: {
          ...context?.diagnostic,
          invocationId: repaired.originalCallId
        }
      })
      if (!result.failed) 
{
        repairRegistry.release(repaired.originalCallId)
      }
      return {
        ...result,
        output: (() => 
{
          try 
{
            const parsed = JSON.parse(result.output) as Record<string, unknown>
            return JSON.stringify({
              ...parsed,
              repair_call_id: parsed.repair_call_id ?? repaired.originalCallId,
              repaired_call_id: repaired.repairedCallId,
              original_call_id: repaired.originalCallId,
              provenance: {
                original: repaired.originalCallId,
                repaired: repaired.repairedCallId,
                corrections: args.corrections
              }
            })
          }
 catch 
{
            return result.output
          }
        })()
      }
    }
  })
  if (edits && editor) tools.push(renameSymbol(view, editor, extras.access))
  if (edits?.remove && edits.move) 
{
    const ops = { remove: edits.remove.bind(edits), move: edits.move.bind(edits) }
    tools.push(moveFile(view, ops), deleteFile(view, ops))
  }
  if (extras.managedCommands) tools.push(bashTool(extras.managedCommands))
  if (extras.todos) tools.push(...todoTools(extras.todos.repository, extras.todos.scope, extras.todos.onChanged, extras.todos.options))
  if (extras.evidence) tools.push(...evidenceTools(extras.evidence.access, undefined, extras.evidence.favourites))
  for (const spec of extras.mcp?.tools ?? []) tools.push(mcpTool(spec, extras.mcp!))
  const top = view.entries(view.root).map((e) => (e.dir ? `${e.name}/` : e.name))
  const reading = extras.instructions !== false
  const instructions = reading ? readRootInstructions(view.root) : undefined
  const folders = reading ? new FolderInstructions(view) : undefined
  /** A finished call with the instructions of the folders it reached, the first time the reply reaches them. */
  const withFolderInstructions = (call: ToolCall, result: ToolResult): ToolResult => 
{
    if (!folders || result.failed) return result
    const found = PLACE_ARGUMENTS.flatMap((name) => 
{
 const place = textArgument("workspace", name, call.args); return place ? folders.for(place) : [] 
})
    return found.length ? { ...result, preface: found.map(folderInstructionsNote).join("\n\n") } : result
  }
  return {
    tools,
    orientation: `The workspace root contains: ${top.slice(0, 40).join(", ")}${top.length > 40 ? ", …" : ""}`,
    instructions,
    instructionFiles: () => [...(instructions ? [instructions.path] : []), ...(folders?.given ?? [])],
    invalidateRepairs: () => repairRegistry.invalidateAll(),
    async run(call, context) 
{
      const tool = tools.find((t) => t.name === call.name)
      if (!tool) 
{
        return {
          output: `There is no tool called ${call.name}. The tools are ${tools.map((t) => t.name).join(", ")}.`,
          summary: `asked for an unknown tool \`${call.name}\``,
          failed: true
        }
      }
      return runTool(tool, call, context)
    }
  }

  async function runTool(tool: Tool, call: ToolCall, context?: ToolContext): Promise<ToolResult> 
{
    let write: OperationAuthorization | undefined
    let invocationId = context?.diagnostic?.invocationId
    const startedAt = Date.now()
    diagnosticEvent("toolcalls", "tool.native.execution.start", context?.diagnostic ?? {}, {
      toolName: call.name,
      implementationType: "native",
      parsedArguments: call.args,
      authorizationDecision: "checking"
    })
    try 
{
      const rawArgs = argumentObject(call.args, call.name)
      const batchKey = context?.diagnostic?.operationId && context?.diagnostic?.requestId
        ? `${context.diagnostic.operationId}:${context.diagnostic.requestId}:${context.diagnostic.step ?? 0}`
        : context?.diagnostic?.invocationId
          ? `invocation:${context.diagnostic.invocationId}`
          : "standalone"
      const retainedInvocation = call.name === "repair_tool_call"
        ? undefined
        : repairRegistry.retain(call, context?.diagnostic?.invocationId, batchKey)
      invocationId = retainedInvocation?.id ?? context?.diagnostic?.invocationId
      const requestedPath = textArgument(call.name, "path", rawArgs)
      if (requestedPath) 
{
        const blocked = view.blocked(requestedPath)
        if (blocked) 
{
          const write = call.name === "create_file" || call.name === "edit_file" || call.name === "edit_lines"
          const message = write
            ? `${requestedPath} is kept from the agent by the team's rules; moriarty does not write there.`
            : `${requestedPath} is kept from the agent by the team's rules and cannot be read.`
          return {
            output: message,
            summary: `\`${requestedPath}\` kept from the agent`,
            failed: true
          }
        }
      }
      if (call.name === "create_file") 
{
        const content = rawArgs.content
        if (typeof content !== "string" || content.length === 0) 
{
          const message = "Operation requires non-empty content."
          const result: ToolResult = {
            output: message,
            summary: "create_file rejected · empty content",
            failed: true
          }
          diagnosticEvent("toolcalls", "tool.native.execution.finish", context?.diagnostic ?? {}, {
            toolName: call.name,
            implementationType: "native",
            parsedArguments: call.args,
            authorizationDecision: "rejected",
            durationMs: Date.now() - startedAt,
            result
          })
          return result
        }
      }
      let args = normalizeDeclaredArguments(
        call.name,
        tool.parameters,
        rawArgs,
        tool.schema as Record<string, unknown> | undefined
      )
      args = normalizeToolArguments(call.name, args)
      const argumentRecovery = getArgumentRecoveryNotes(args)
      checkDeclaredArguments(call.name, tool.parameters, args)
      if (call.name === "edit_lines" && !Object.prototype.hasOwnProperty.call(args, "expected_hash")) 
{
        return structuredErrorResult(
          argumentFailure("missing_argument", "edit_lines requires expected_hash: the whole-file content fingerprint read_file gave for this source.", {
            required_argument: "expected_hash",
            recovery: "Read the file with read_file, then send its content_hash as expected_hash."
          }),
          call.name
        )
      }
      /** Whether this call reads, as the tool says when the call itself decides (a typed git operation). */
      const reads = tool.readOnlyFor ? tool.readOnlyFor(args) : tool.readOnly
      /** The file this call is about: the one it named, or the one its content fingerprint names. */
      let source: ResolvedSource | undefined
      if (tool.hashAddressable && !textArgument(call.name, "path", args)) 
{
        const resolved = await resolveSourceTarget(resolverOptions, { tool: call.name, args, kind: reads ? "read" : "write", operation: mutationOperationOf(call.name), signal: context?.signal })
        if (!resolved.ok) 
{
          const repairable = ["missing_target","invalid_hash","hash_unproven","hash_not_found","ambiguous_hash","stale_hash","hash_mismatch"].includes(resolved.detail.code)
          if (invocationId && repairable) 
{
            repairRegistry.mark(invocationId, "failed_validation")
            const retained = repairRegistry.get(invocationId)
            if (retained) 
{
              const detail = {
                ...resolved.detail,
                repair_call_id: retained.id,
                repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`,
                original_arguments_available: true
              }
              return {
                ...structuredErrorResult(detail, call.name),
                output: JSON.stringify({
                  ok: false,
                  error: detail,
                  repair_call_id: retained.id,
                  repair_instructions: detail.repair_instructions,
                  original_arguments_available: true
                }),
                error: detail
              }
            }
          }
          return structuredErrorResult(resolved.detail, call.name)
        }
        source = resolved
      }
      if (extras.access && !source?.write) 
{
        /* The host's decision for this call, read from the settings and the recorded restriction - never from what the model wrote. It decides which requests this call can be approved for. */
        const decision = call.name === "git" ? await extras.gitCallDecision?.(args) : undefined
        const outcome = await extras.access.authorize(accessTargetsOf(call.name, args, view.root, decision), call.name, context?.signal)
        if (!outcome.ok) 
{
          const refused = structuredErrorResult(
            argumentFailure("permission_denied", outcome.message, { required_argument: "path" }),
            call.name
          )
          diagnosticEvent("toolcalls", "tool.native.execution.finish", context?.diagnostic ?? {}, {
            toolName: call.name,
            implementationType: "native",
            parsedArguments: call.args,
            authorizationDecision: "denied",
            durationMs: Date.now() - startedAt,
            result: refused
          })
          return refused
        }
        write = outcome.write
      }
 else if (source?.write) 
{
        write = source.write
      }
      const run = () => 
{
        if (!reads && context?.signal?.aborted) throw new ToolInputError("The execution stopped before this tool could run.")
        // The write approval comes only from this call's authorization, never from the caller's context.
        return tool.run(args, { ...context, write, source })
      }
      let result = withFolderInstructions(call, await (reads ? run() : serializeMutation(run)))
      if (invocationId) 
{
        let detail = result.error
        if (!detail) 
{
          try 
{
            const parsed = JSON.parse(result.output) as { error?: ToolErrorDetail }
            detail = parsed?.error
          }
 catch 
{
            // Text-only failures have no structured execution classification.
          }
        }
        if (detail) 
{
          const repairable = ["missing_argument", "invalid_argument_type", "invalid_range", "malformed_arguments", "invalid_hash", "stale_hash", "hash_mismatch", "hash_unproven", "hash_not_found", "ambiguous_hash"].includes(detail.code)
          if (detail.executed === false && repairable) 
{
            repairRegistry.mark(invocationId, "failed_validation")
          }
 else if (!result.failed) 
{
            repairRegistry.completeSuccess(invocationId, batchKey)
          }
 else if (detail.executed === true) 
{
            repairRegistry.mark(invocationId, "executed")
          }
 else 
{
            repairRegistry.mark(invocationId, "unknown")
          }
          if (detail.executed === false && repairable) 
{
            const retained = repairRegistry.get(invocationId)
            if (retained) 
{
              const repairDetail = {
                ...detail,
                repair_call_id: retained.id,
                original_arguments_available: true,
                repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`
              }
              result = {
                ...result,
                error: repairDetail,
                output: (() => 
{
                  try 
{
                    const parsed = JSON.parse(result.output) as Record<string, unknown>
                    return JSON.stringify({
                      ...parsed,
                      repair_call_id: retained.id,
                      repair_instructions: repairDetail.repair_instructions,
                      original_arguments_available: true
                    })
                  }
 catch 
{
                    return result.output
                  }
                })()
              }
            }
          }
        }
 else if (!result.failed) 
{
          repairRegistry.completeSuccess(invocationId, batchKey)
        }
 else 
{
          repairRegistry.mark(invocationId, "unknown")
        }
      }
      if (argumentRecovery.length) 
{
        try 
{
          const parsed = JSON.parse(result.output) as unknown
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) 
{
            const recoveredOutput = { ...(parsed as Record<string, unknown>), argument_recovery: argumentRecovery }
            result = { ...result, output: JSON.stringify(recoveredOutput), rawOutput: JSON.stringify(recoveredOutput) }
          }
        }
 catch 
{
          // Text-only tool results keep their existing shape; recovery remains in diagnostics.
        }
      }
      if (call.name === "edit_lines" && !result.failed) 
{
        let partial = result.output.includes("only some requested")
        try 
{
          const parsed = JSON.parse(result.output) as Record<string, unknown>
          partial = partial ||
            parsed.post_save === "partially_applied" ||
            parsed.requested_edits === "partial" ||
            parsed.requested_edits === "conflicted" ||
            parsed.requested_edits === "unresolved"
        }
 catch 
{
          // Text-only results keep their existing shape; only JSON results can carry partial verification.
        }
        if (partial) 
{
          result = {
            ...result,
            severity: "warning",
            summary: "edit_lines warning · save completed; requested edits are not fully verified"
          }
        }
      }
      diagnosticEvent("toolcalls", "tool.native.execution.finish", context?.diagnostic ?? {}, {
        toolName: call.name,
        implementationType: "native",
        parsedArguments: call.args,
        authorizationDecision: write ? "approved-with-write" : "approved",
        durationMs: Date.now() - startedAt,
        rawResult: result,
        modelVisibleResult: result.output
      })
      return result
    }
 catch (error) 
{
      // Whatever goes wrong inside a tool is the model's to read and work
      // around; it never ends the reply. A refusal of the model's input is
      // given whole (it may show the lines to use instead); anything else,
      // and the step's summary, keeps to the first line.
      if (error instanceof ToolArgumentError) 
{
        if (invocationId) 
{
          repairRegistry.mark(invocationId, "failed_validation")
        }
        if (call.name === "edit_lines") 
{
          let result = lineEditErrorResult(lineEditFailure(error.detail.code as LineEditFailureCode, error.detail.message, error.detail.current_hash, {
            required_argument: error.detail.required_argument,
            candidates: error.detail.candidates,
            recovery: error.detail.recovery
          }))
          if (invocationId) 
{
            const retained = repairRegistry.get(invocationId)
            if (retained) 
{
              result = {
                ...result,
                output: JSON.stringify({
                  ...JSON.parse(result.output),
                  repair_call_id: retained.id,
                  repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`,
                  original_arguments_available: true
                }),
                error: {
                  ...error.detail,
                  repair_call_id: retained.id,
                  repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`,
                  original_arguments_available: true
                }
              }
            }
          }
          diagnosticEvent("toolcalls", "tool.native.execution.finish", context?.diagnostic ?? {}, {
            toolName: call.name,
            implementationType: "native",
            parsedArguments: call.args,
            authorizationDecision: "approved",
            durationMs: Date.now() - startedAt,
            result,
            error: { name: error.name, message: error.message }
          })
          return result
        }
          if (!context?.diagnostic) 
{
            return {
              output: error.detail.message,
              summary: `${call.name} failed · ${error.detail.message.split("\n")[0]}`,
              failed: true
            }
          }
        let result = structuredErrorResult(error.detail, call.name)
        if (invocationId) 
{
          const retained = repairRegistry.get(invocationId)
          if (retained) 
{
            result = {
              ...result,
              output: JSON.stringify({
                ok: false,
                error: {
                  ...error.detail,
                  repair_call_id: retained.id,
                  repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`,
                  original_arguments_available: true
                },
                repair_call_id: retained.id,
                repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`,
                original_arguments_available: true
              }),
              error: {
                ...error.detail,
                repair_call_id: retained.id,
                repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`,
                original_arguments_available: true
              }
            }
          }
        }
        diagnosticEvent("toolcalls", "tool.native.execution.finish", context?.diagnostic ?? {}, {
          toolName: call.name,
          implementationType: "native",
          parsedArguments: call.args,
          authorizationDecision: "approved",
          durationMs: Date.now() - startedAt,
          result,
          error: { name: error.name, message: error.message }
        })
        return result
      }
      if (error instanceof LineEditError) 
{
        if (invocationId) 
{
          const repairable = ["missing_argument", "invalid_argument_type", "invalid_range", "malformed_arguments", "invalid_hash", "stale_hash", "hash_mismatch", "hash_unproven", "hash_not_found", "ambiguous_hash"].includes(error.detail.code)
          repairRegistry.mark(invocationId, repairable ? "failed_validation" : "unknown")
        }
        let detail = error.detail
        if (detail.code === "stale_hash" || detail.code === "hash_mismatch") 
{
          detail = {
            ...detail,
            source_version: "unchanged",
            mutation_occurred: false
          }
        }
        if ((detail.code === "stale_hash" || detail.code === "hash_mismatch") && context?.source?.absolute) 
{
          const text = await view.text(context.source.absolute)
          if (text !== undefined) 
{
            const lines = linesOf(text)
            const requested = typeof call.args.edits === "string" ? [] : Array.isArray(call.args.edits) ? call.args.edits as Array<Record<string, unknown>> : []
            const targets = requested.flatMap((edit) => 
{
              const line = typeof edit.line === "number" ? edit.line : typeof edit.start_line === "number" ? edit.start_line : undefined
              return line === undefined ? [] : [{ startLine: Math.max(1, line - 3), endLine: Math.min(Math.max(1, lines.length), line + 3) }]
            })
            const ranges = targets.length
              ? targets.sort((a, b) => a.startLine - b.startLine).reduce<Array<{ startLine: number, endLine: number }>>((merged, range) => 
{
                  const last = merged[merged.length - 1]
                  if (last && range.startLine <= last.endLine + 1) last.endLine = Math.max(last.endLine, range.endLine)
                  else merged.push({ ...range })
                  return merged
                }, [])
              : lines.length ? [{ startLine: 1, endLine: Math.min(lines.length, 7) }] : []
            detail = lineEditFailure(detail.code, detail.message, detail.current_hash, {
              total_lines: lines.length,
              refreshed_ranges: ranges,
              source_version: "unchanged",
              mutation_occurred: false
            })
          }
        }
        let result = lineEditErrorResult(detail)
        if (invocationId) 
{
          const retained = repairRegistry.get(invocationId)
          if (retained && ["missing_argument","invalid_argument_type","invalid_range","malformed_arguments","invalid_hash","stale_hash","hash_mismatch","hash_unproven","hash_not_found","ambiguous_hash"].includes(detail.code)) 
{
            result = {
              ...result,
              output: JSON.stringify({
                ...JSON.parse(result.output),
                repair_call_id: retained.id,
                repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`,
                original_arguments_available: true
              }),
              error: {
                code: detail.code,
                message: detail.message,
                executed: false,
                current_hash: detail.current_hash,
                required_argument: detail.required_argument,
                recovery: detail.recovery,
                repair_call_id: retained.id,
                repair_instructions: `Send repair_tool_call with repair_call_id "${retained.id}" and only the required corrections.`,
                original_arguments_available: true
              }
            }
          }
        }
        diagnosticEvent("toolcalls", "tool.native.execution.finish", context?.diagnostic ?? {}, {
          toolName: call.name,
          implementationType: "native",
          parsedArguments: call.args,
          authorizationDecision: "approved",
          durationMs: Date.now() - startedAt,
          result,
          error: { name: error.name, message: error.message }
        })
        return result
      }
      if (call.name === "edit_lines") 
{
        const message = error instanceof Error ? error.message : String(error)
        const result = lineEditErrorResult(lineEditFailure("application_failed", message))
        diagnosticEvent("toolcalls", "tool.native.execution.finish", context?.diagnostic ?? {}, {
          toolName: call.name,
          implementationType: "native",
          parsedArguments: call.args,
          authorizationDecision: "approved",
          durationMs: Date.now() - startedAt,
          result,
          error: { name: error instanceof Error ? error.name : "Error", message }
        })
        return result
      }
      const full = error instanceof Error ? error.message : String(error)
      const message = full.split("\n")[0]
      const result = error instanceof ToolInputError
        ? { output: full, summary: `${call.name} failed · ${message}`, failed: true }
        : { output: `${call.name} could not run: ${message}`, summary: `${call.name} failed · ${message}`, failed: true }
      diagnosticEvent("toolcalls", "tool.native.execution.finish", context?.diagnostic ?? {}, {
        toolName: call.name,
        implementationType: "native",
        parsedArguments: call.args,
        authorizationDecision: "approved",
        durationMs: Date.now() - startedAt,
        result,
        error: { name: error instanceof Error ? error.name : "Error", message: full }
      })
      return result
    }
 finally 
{
      // A once grant was for this call alone, and so is its write approval.
      extras.access?.endCall()
      write?.end()
    }
  }
}

export type WorkspaceSearchMode = "auto" | "path" | "symbol" | "literal" | "regex"
export interface WorkspaceSearchHit { uri?: string; path: string; line?: number; column?: number; category: "path" | "symbol" | "content"; symbol?: string; kind?: string; preview: string; source: "index" | "live" }
/** What the project's existing index already holds for one path, so a search need not read the file from disk. */
export interface GrepRow
{
  /** The indexed text, when the row holds content. */
  text?: string
  /** The size the row was written from, for a freshness check against the file on disk. */
  size?: number
  /** The modification time the row was written from, for the same check. */
  mtimeMs?: number | null
  /** The editor holds unsaved changes, so the row is not the text the file has now. */
  dirty?: boolean
  /** Why the index holds no content for it, when it holds none. */
  skipReason?: string
}

/** The rows the existing index holds for one search scope. */
export interface GrepRows
{
  /** Whether the index holds every eligible file of the scope, so it may supply the candidates. */
  complete: boolean
  /** Why it does not claim that, when it does not. */
  reason?: string
  /** Keyed by absolute path. */
  rows: Map<string, GrepRow>
}
export interface WorkspaceSearchProvider {
  search(request: { query: string; mode?: WorkspaceSearchMode; path?: string; limit?: number; offset?: number }, scope?: string, signal?: AbortSignal): Promise<{ results: WorkspaceSearchHit[]; total: number }>
  /** Catch the index up with the files a dedicated native mutation just saved. */
  refresh?(changes: readonly IndexChange[]): Promise<IndexRefreshOutcome>
  /** Optional fingerprint leads and coverage from the unified project index. */
  candidatesFor?(fingerprint: string): Promise<string[]>
  coverage?(shown: string[]): Promise<{ complete: boolean; fresh: boolean; unexamined?: number; reason?: string; eligibleRecords?: number; excludedRecords?: number; unknownPaths?: string[] }>
  /** Stage 4: the source changes an index observed (rename, create, delete, external change). Reporting one claims no state. */
  observeSourceEvents?(listener: (event: SourceEvent) => void): void
  /** What the existing index already holds for a directory or workspace search, so grep may use it without asking. */
  grepRows?(scope: { kind: "workspace" | "directory"; absolute: string }, signal?: AbortSignal): Promise<GrepRows>
}
